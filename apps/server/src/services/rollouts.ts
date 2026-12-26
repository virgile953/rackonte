import { randomUUID } from 'node:crypto'
import type { AppDatabase } from '@monitoring/database'
import { agentReleases, machines, provisioningJobs, rollouts } from '@monitoring/database'
import type { ProvisioningJobDTO, RolloutDTO } from '@monitoring/protocol'
import { and, desc, eq, inArray } from 'drizzle-orm'
import type { AppConfig } from '../config.ts'
import { changesOf } from '../db-utils.ts'
import type { EventBus } from '../events.ts'
import type { Logger } from '../logger.ts'
import type { AuditService } from './audit.ts'
import { assertExternalExecutionAllowed } from './execution.ts'
import type { ProvisioningService } from './provisioning.ts'
import type { AgentReleaseService } from './releases.ts'
import { finalizeTerminalRollout } from './rollout-lifecycle.ts'

export class RolloutError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 422 = 400,
  ) {
    super(message)
    this.name = 'RolloutError'
  }
}

export class RolloutService {
  constructor(
    private readonly db: AppDatabase,
    private readonly config: AppConfig,
    private readonly provisioning: ProvisioningService,
    private readonly releases: AgentReleaseService,
    private readonly audit: AuditService,
    private readonly bus: EventBus,
    private readonly logger: Logger,
  ) {
    void this.logger
  }

  async create(input: {
    name?: string
    releaseByMachine?: ReadonlyMap<string, string>
    releaseId: string
    machineIds: string[]
    canaryMachineId?: string | null
    stopOnFailure?: boolean
    deferredUntil?: number | null
    deferOffline?: boolean
    actor: string
  }): Promise<RolloutDTO> {
    assertExternalExecutionAllowed(this.config, 'provisioning')
    if (!this.config.provisioningEnabled) {
      throw new RolloutError('provisioning_disabled', 'The provisioning worker is disabled', 403)
    }
    const release = this.db
      .select()
      .from(agentReleases)
      .where(eq(agentReleases.id, input.releaseId))
      .get()
    if (!release) throw new RolloutError('release_not_found', 'Agent release not found', 404)
    const plan = input.releaseByMachine
    const groups = plan ? [...new Set(plan.values())] : [input.releaseId]
    const candidates = groups.flatMap((releaseId) => {
      const artifact = this.releases.get(releaseId)
      if (
        !artifact ||
        artifact.version !== release.version ||
        (plan && !this.releases.verifyArtifact(artifact))
      )
        throw new RolloutError(
          'stale_preview',
          'Release changed. Review the deployment again.',
          409,
        )
      const preview = this.releases.preview({
        releaseId,
        machineIds: plan
          ? [...plan].filter(([, id]) => id === releaseId).map(([id]) => id)
          : input.machineIds,
      })
      return [...preview.eligible, ...(input.deferOffline ? preview.offline : [])]
    })
    const eligible = new Map(candidates.map((machine) => [machine.machineId, machine]))
    if (
      plan &&
      (eligible.size !== plan.size ||
        candidates.some((m) => !plan.has(m.machineId) || m.agentVersion === release.version))
    )
      throw new RolloutError(
        'stale_preview',
        'Target eligibility changed. Review the deployment again.',
        409,
      )
    if (!eligible.size) {
      throw new RolloutError(
        'no_eligible_machines',
        'None of the selected machines can receive this release',
        422,
      )
    }
    const canaryId =
      input.canaryMachineId && eligible.has(input.canaryMachineId)
        ? input.canaryMachineId
        : (candidates.find((m) => m.status !== 'offline')?.machineId ?? null)
    if (input.canaryMachineId && !eligible.has(input.canaryMachineId)) {
      throw new RolloutError('invalid_canary', 'The canary machine is not eligible', 422)
    }
    const ordered = [...eligible.values()].sort((left, right) => {
      if (left.machineId === canaryId) return -1
      if (right.machineId === canaryId) return 1
      return left.displayName.localeCompare(right.displayName)
    })
    const now = Date.now()
    const rolloutId = randomUUID()
    const options = {
      grouped: Boolean(plan),
      ...(plan
        ? {
            artifacts: groups.map((id) => {
              const r = this.releases.get(id)!
              return { id, platform: r.platform, architecture: r.arch, checksum: r.checksum }
            }),
            installed: Object.fromEntries(ordered.map((m) => [m.machineId, m.agentVersion])),
          }
        : {}),
      canaryMachineId: canaryId ?? null,
      stopOnFailure: input.stopOnFailure ?? true,
      deferOffline: input.deferOffline ?? false,
      machineIds: ordered.map((machine) => machine.machineId),
    }
    this.db
      .insert(rollouts)
      .values({
        id: rolloutId,
        name: input.name?.trim() || `Agent ${release.version} rollout`,
        status: plan ? 'preparing' : 'running',
        releaseId: release.id,
        options,
        createdBy: input.actor,
        startedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    const jobs: ProvisioningJobDTO[] = []
    try {
      for (const machine of ordered) {
        if (machine.agentVersion === release.version) continue
        jobs.push(
          await this.provisioning.createUpdateJob(
            machine.machineId,
            plan?.get(machine.machineId) ?? release.id,
            input.actor,
            {
              rolloutId,
              deferredUntil: machine.status === 'offline' ? (input.deferredUntil ?? null) : null,
              idempotencyKey: `rollout:${rolloutId}:${machine.machineId}`,
            },
          ),
        )
      }
      if (plan) {
        const changed = this.db
          .update(rollouts)
          .set({ status: 'running' })
          .where(and(eq(rollouts.id, rolloutId), eq(rollouts.status, 'preparing')))
          .run()
        if (!changesOf(changed))
          throw new RolloutError('stale_preview', 'Deployment cancelled during preparation', 409)
      }
    } catch (error) {
      if (plan) {
        this.cancel(rolloutId, input.actor)
        throw error
      }
      this.db
        .update(rollouts)
        .set({ status: 'paused', updatedAt: Date.now() })
        .where(eq(rollouts.id, rolloutId))
        .run()
      throw error
    }
    if (!jobs.length) {
      this.db
        .update(rollouts)
        .set({ status: 'completed', finishedAt: Date.now(), updatedAt: Date.now() })
        .where(eq(rollouts.id, rolloutId))
        .run()
    }
    this.audit.log(
      { type: 'user', id: input.actor },
      'rollout.create',
      { type: 'rollout', id: rolloutId },
      {
        releaseId: release.id,
        version: release.version,
        machineIds: ordered.map((machine) => machine.machineId),
        canaryMachineId: canaryId ?? null,
      },
    )
    return this.get(rolloutId)
  }

  list(limit = 50): RolloutDTO[] {
    return this.db
      .select()
      .from(rollouts)
      .orderBy(desc(rollouts.createdAt))
      .limit(Math.min(limit, 100))
      .all()
      .map((row) => this.dto(row))
  }

  /** Repairs terminal rollout rows left behind before automatic finalization existed. */
  reconcileTerminal(): number {
    const rows = this.db
      .select({ id: rollouts.id })
      .from(rollouts)
      .where(inArray(rollouts.status, ['running', 'paused']))
      .all()
    let reconciled = 0
    for (const row of rows) {
      if (finalizeTerminalRollout(this.db, row.id)) reconciled += 1
    }
    return reconciled
  }

  get(id: string): RolloutDTO {
    const row = this.db.select().from(rollouts).where(eq(rollouts.id, id)).get()
    if (!row) throw new RolloutError('rollout_not_found', 'Rollout not found', 404)
    return this.dto(row)
  }

  pause(id: string, actor: string): RolloutDTO {
    const row = this.require(id)
    if (row.status !== 'running')
      throw new RolloutError('invalid_state', 'Only a running rollout can be paused', 409)
    this.db.transaction((tx) => {
      tx.update(rollouts)
        .set({ status: 'paused', updatedAt: Date.now() })
        .where(eq(rollouts.id, id))
        .run()
      tx.update(provisioningJobs)
        .set({ status: 'paused', updatedAt: Date.now() })
        .where(and(eq(provisioningJobs.rolloutId, id), eq(provisioningJobs.status, 'queued')))
        .run()
    })
    this.audit.log({ type: 'user', id: actor }, 'rollout.pause', { type: 'rollout', id })
    return this.get(id)
  }

  resume(id: string, actor: string): RolloutDTO {
    const row = this.require(id)
    if (row.status !== 'paused')
      throw new RolloutError('invalid_state', 'Only a paused rollout can be resumed', 409)
    this.db.transaction((tx) => {
      tx.update(rollouts)
        .set({ status: 'running', updatedAt: Date.now() })
        .where(eq(rollouts.id, id))
        .run()
      tx.update(provisioningJobs)
        .set({ status: 'queued', updatedAt: Date.now() })
        .where(and(eq(provisioningJobs.rolloutId, id), eq(provisioningJobs.status, 'paused')))
        .run()
    })
    this.audit.log({ type: 'user', id: actor }, 'rollout.resume', { type: 'rollout', id })
    return this.get(id)
  }

  cancel(id: string, actor: string): RolloutDTO {
    const row = this.require(id)
    if (['completed', 'cancelled'].includes(row.status)) return this.dto(row)
    const now = Date.now()
    this.db.transaction((tx) => {
      tx.update(rollouts)
        .set({ status: 'cancelled', finishedAt: now, updatedAt: now })
        .where(eq(rollouts.id, id))
        .run()
      tx.update(provisioningJobs)
        .set({ status: 'cancelled', finishedAt: now, updatedAt: now })
        .where(
          and(
            eq(provisioningJobs.rolloutId, id),
            inArray(provisioningJobs.status, ['queued', 'retrying', 'paused']),
          ),
        )
        .run()
      tx.update(provisioningJobs)
        .set({ cancelRequested: true, updatedAt: now })
        .where(and(eq(provisioningJobs.rolloutId, id), eq(provisioningJobs.status, 'running')))
        .run()
    })
    this.audit.log({ type: 'user', id: actor }, 'rollout.cancel', { type: 'rollout', id })
    return this.get(id)
  }

  retryFailed(id: string, actor: string): RolloutDTO {
    const rollout = this.require(id)
    if (['completed', 'cancelled', 'preparing'].includes(rollout.status))
      throw new RolloutError('invalid_state', 'Only unfinished deployments may be retried', 409)
    const failed = this.db
      .select()
      .from(provisioningJobs)
      .where(and(eq(provisioningJobs.rolloutId, id), eq(provisioningJobs.status, 'failed')))
      .all()
    if (rollout.options.grouped) {
      for (const job of failed) {
        const candidate = job.releaseId ? this.releases.get(job.releaseId) : null
        if (
          !candidate ||
          !job.machineId ||
          !this.releases.verifyArtifact(candidate) ||
          this.releases.preview({ releaseId: candidate.id, machineIds: [job.machineId] }).eligible
            .length !== 1
        )
          throw new RolloutError(
            'stale_preview',
            'Failed target must be eligible before retrying',
            409,
          )
      }
    }
    for (const job of failed) {
      this.db
        .update(provisioningJobs)
        .set({ status: 'retrying', error: null, cancelRequested: false, updatedAt: Date.now() })
        .where(eq(provisioningJobs.id, job.id))
        .run()
    }
    if (failed.length) {
      const now = Date.now()
      this.db.transaction((tx) => {
        tx.update(provisioningJobs)
          .set({ status: 'queued', updatedAt: now })
          .where(and(eq(provisioningJobs.rolloutId, id), eq(provisioningJobs.status, 'paused')))
          .run()
        tx.update(rollouts)
          .set({ status: 'running', finishedAt: null, updatedAt: now })
          .where(eq(rollouts.id, id))
          .run()
      })
      this.audit.log({ type: 'user', id: actor }, 'rollout.retry_failed', { type: 'rollout', id })
    }
    return this.get(id)
  }

  /** Called by the worker after a job failure. */
  onJobFailed(jobId: string): void {
    const job = this.db.select().from(provisioningJobs).where(eq(provisioningJobs.id, jobId)).get()
    if (!job?.rolloutId) return
    const rollout = this.db.select().from(rollouts).where(eq(rollouts.id, job.rolloutId)).get()
    if (!rollout) return
    const options = (rollout.options ?? {}) as { stopOnFailure?: boolean }
    if (options.stopOnFailure === false) return
    this.db.transaction((tx) => {
      tx.update(rollouts)
        .set({ status: 'paused', updatedAt: Date.now() })
        .where(eq(rollouts.id, rollout.id))
        .run()
      tx.update(provisioningJobs)
        .set({ status: 'paused', updatedAt: Date.now() })
        .where(
          and(eq(provisioningJobs.rolloutId, rollout.id), eq(provisioningJobs.status, 'queued')),
        )
        .run()
    })
    this.bus.emit('provisioning.changed', { jobId })
  }

  private require(id: string) {
    const row = this.db.select().from(rollouts).where(eq(rollouts.id, id)).get()
    if (!row) throw new RolloutError('rollout_not_found', 'Rollout not found', 404)
    return row
  }

  private dto(row: typeof rollouts.$inferSelect): RolloutDTO {
    const finalized = finalizeTerminalRollout(this.db, row.id)
    if (finalized) {
      row.status = finalized.status
      row.finishedAt = finalized.finishedAt
      row.updatedAt = finalized.updatedAt
    }
    const release = row.releaseId
      ? this.db.select().from(agentReleases).where(eq(agentReleases.id, row.releaseId)).get()
      : null
    const jobs = this.db
      .select()
      .from(provisioningJobs)
      .where(eq(provisioningJobs.rolloutId, row.id))
      .orderBy(provisioningJobs.createdAt)
      .all()
      .map((job) => this.provisioning.toDto(job))
    const machineNames = new Map(
      this.db
        .select({ id: machines.id, name: machines.displayName })
        .from(machines)
        .all()
        .map((machine) => [machine.id, machine.name]),
    )
    for (const job of jobs) {
      job.machineName = job.machineId ? (machineNames.get(job.machineId) ?? null) : null
      if (job.status === 'queued' && job.deferredUntil && job.deferredUntil > Date.now()) {
        job.status = 'deferred'
      }
    }
    const artifacts = (row.options.artifacts ?? []) as Array<{
      id: string
      platform?: string
      architecture: string
    }>
    return {
      architectureProgress: artifacts.map((artifact) => {
        const group = jobs.filter((job) => job.releaseId === artifact.id)
        return {
          architecture: artifact.architecture,
          platform: artifact.platform,
          total: group.length,
          completed: group.filter((j) => j.status === 'completed').length,
          failed: group.filter((j) => j.status === 'failed').length,
        }
      }),
      id: row.id,
      name: row.name,
      status: row.status,
      releaseId: row.releaseId,
      releaseVersion: release?.version ?? null,
      options: (row.options ?? {}) as Record<string, unknown>,
      jobs,
      createdAt: row.createdAt,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      updatedAt: row.updatedAt,
    }
  }
}
