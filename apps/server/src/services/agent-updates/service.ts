import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { AppDatabase } from '@monitoring/database'
import {
  agentCommands,
  agentReleases,
  agentUpdateJobs,
  agentUpdateTransitions,
  machines,
  provisioningJobs,
} from '@monitoring/database'
import type {
  AgentUpdateJobDTO,
  AgentUpdateJobState,
  AgentUpdateOperation,
  AgentUpdateTransitionDTO,
  EnqueueAgentUpdateRequest,
} from '@monitoring/protocol'
import { AgentUpdateCommandPayloadSchema } from '@monitoring/protocol'
import { redactText } from '@monitoring/shared/redact.ts'
import { compareSemVer, isSemVer } from '@monitoring/shared/semver.ts'
import { and, desc, eq, inArray } from 'drizzle-orm'
import type { AppConfig } from '../../config.ts'
import type { EventBus } from '../../events.ts'
import type { Logger } from '../../logger.ts'
import type { AgentCommandCompletion, AgentCommandService } from '../agent-commands.ts'
import type { AuditActor, AuditService } from '../audit.ts'
import { assertExternalExecutionAllowed } from '../execution.ts'
import { normalizeMachineArchitecture, resolvePlatform } from '../platform.ts'
import type { AgentReleaseService } from '../releases.ts'
import type { SoftwareUpdatesService } from '../software-updates/service.ts'
import {
  AGENT_UPDATE_ACTIVE_STATES,
  AGENT_UPDATE_ALL_STATES,
  hasAgentUpdateCapability,
  isAgentUpdateTerminal,
  metadataContainsWindowsRelease,
} from './eligibility.ts'
import { AgentUpdateError } from './errors.ts'

type JobRow = typeof agentUpdateJobs.$inferSelect
type ReleaseRow = typeof agentReleases.$inferSelect
type MachineRow = typeof machines.$inferSelect

interface PreparedAgentUpdateJob {
  id: string
  machineId: string
  releaseId: string
  version: string
  previousVersion: string
  operation: AgentUpdateOperation
  checksum: string
  sizeBytes: number
  downloadExpiresAt: number
  createdAt: number
  actor: string
  payload: Record<string, unknown>
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const DOWNLOAD_GRANT_TTL_MS = 15 * 60_000
export const AGENT_UPDATE_CONFIRMATION_TIMEOUT_MS = 15 * 60_000
const ACTIVE_RECONCILE_INTERVAL_MS = 2_000
const COMMAND_RETRY_BASE_MS = 500
const COMMAND_RETRY_MAX_MS = 10_000
const STALE_JOB_AGE_MS = 24 * 60 * 60_000
const MAX_DETAIL_LENGTH = 500
const POST_INSTALL_STATES: readonly AgentUpdateJobState[] = [
  'installing',
  'restarting',
  'awaiting_confirmation',
  'rolling_back',
]

function sanitizeDetail(value: string | null | undefined): string | null {
  if (!value) return null
  const cleaned = redactText(value.replace(/[\r\n]+/g, ' ').trim())
  if (!cleaned) return null
  return cleaned.length > MAX_DETAIL_LENGTH ? cleaned.slice(0, MAX_DETAIL_LENGTH) : cleaned
}

function isRetryableAgentUpdateBusyError(error: string | null | undefined): boolean {
  if (!error) return false
  return /another agent update|update lock busy|already (?:active|in progress|pending)|confirmation.*(?:in progress|pending|busy)|update.*in progress/i.test(
    error,
  )
}

function isDuplicateUpdateReplayError(error: string | null | undefined): boolean {
  if (!error) return false
  return /duplicate update request|update request.*already/i.test(error)
}

function shouldReplaceAgentPreviousVersion(
  existing: string | null | undefined,
  candidate: string,
): boolean {
  if (!existing) return true
  if (!isSemVer(existing)) return true
  try {
    return compareSemVer(candidate, existing) > 0
  } catch {
    return true
  }
}

function awaitingConfirmationDetail(agentVersion: string): string {
  return `Agent version ${agentVersion} connected after restart; awaiting confirmation`
}

function linearRank(state: AgentUpdateJobState): number {
  const order: AgentUpdateJobState[] = [
    'pending',
    'downloading',
    'verifying',
    'installing',
    'restarting',
    'awaiting_confirmation',
  ]
  return order.indexOf(state)
}

export class AgentUpdatesService {
  private reconcileTimer: ReturnType<typeof setInterval> | null = null
  private readonly commandRetryAttempts = new Map<string, number>()

  constructor(
    private readonly db: AppDatabase,
    private readonly config: AppConfig,
    private readonly commands: AgentCommandService,
    private readonly releases: AgentReleaseService,
    private readonly softwareUpdates: SoftwareUpdatesService,
    private readonly audit: AuditService,
    private readonly bus: EventBus,
    private readonly logger: Logger,
  ) {}

  start(): void {
    if (this.reconcileTimer) return
    this.runActiveReconcile()
    this.reconcileTimer = setInterval(() => {
      this.runActiveReconcile()
    }, ACTIVE_RECONCILE_INTERVAL_MS)
    this.reconcileTimer.unref?.()
  }

  stop(): void {
    if (this.reconcileTimer) clearInterval(this.reconcileTimer)
    this.reconcileTimer = null
  }

  private runActiveReconcile(): void {
    try {
      this.reconcileActive()
    } catch (error) {
      this.logger.warn('agent_update.reconcile_active_failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  /**
   * Bounded background reconciliation for active Windows update jobs. It
   * completes jobs whose authenticated agent is already running the target
   * version and fails jobs that exceeded the confirmation deadline so an
   * abandoned operation cannot block future updates indefinitely.
   */
  reconcileActive(now = Date.now()): number {
    const rows = this.db
      .select({ id: agentUpdateJobs.id })
      .from(agentUpdateJobs)
      .where(inArray(agentUpdateJobs.state, [...AGENT_UPDATE_ACTIVE_STATES]))
      .all()
    let changed = 0
    for (const row of rows) {
      try {
        const before = this.requireRow(row.id)
        const after = this.reconcileJob(row.id, 'system', now)
        if (after.state !== before.state) changed += 1
      } catch (error) {
        this.logger.warn('agent_update.reconcile_failed', {
          jobId: row.id,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return changed
  }

  enqueueJob(input: EnqueueAgentUpdateRequest & { actor: string }): AgentUpdateJobDTO {
    const prepared = this.prepareJob(input)
    this.insertPreparedJobs([prepared])
    this.publishPreparedJobs([prepared])
    return this.dto(this.requireRow(prepared.id))
  }

  /**
   * Validates a batch without mutating state. Soft-deployment routes call this
   * before creating a rollout so deterministic target errors cannot leave a
   * partial rollout behind.
   */
  validateJobs(inputs: Array<EnqueueAgentUpdateRequest & { actor: string }>): void {
    this.prepareJobs(inputs)
  }

  /**
   * Enqueues all jobs, transitions and command rows in one SQLite transaction.
   * Either every job becomes pending or none do.
   */
  enqueueJobs(inputs: Array<EnqueueAgentUpdateRequest & { actor: string }>): AgentUpdateJobDTO[] {
    const prepared = this.prepareJobs(inputs)
    if (prepared.length === 0) return []
    this.insertPreparedJobs(prepared)
    this.publishPreparedJobs(prepared)
    return prepared.map((job) => this.dto(this.requireRow(job.id)))
  }

  private prepareJobs(
    inputs: Array<EnqueueAgentUpdateRequest & { actor: string }>,
  ): PreparedAgentUpdateJob[] {
    const prepared = inputs.map((input) => this.prepareJob(input))
    const seen = new Set<string>()
    for (const job of prepared) {
      if (seen.has(job.machineId)) {
        throw new AgentUpdateError(
          'update_in_progress',
          'Only one agent update per machine can be queued in a single batch',
          409,
        )
      }
      seen.add(job.machineId)
    }
    return prepared
  }

  private insertPreparedJobs(prepared: PreparedAgentUpdateJob[]): void {
    if (prepared.length === 0) return
    this.db.transaction((tx) => {
      for (const job of prepared) {
        tx.insert(agentUpdateJobs)
          .values({
            id: job.id,
            machineId: job.machineId,
            releaseId: job.releaseId,
            version: job.version,
            previousVersion: job.previousVersion,
            operation: job.operation,
            platform: 'windows',
            arch: 'amd64',
            checksum: job.checksum,
            sizeBytes: job.sizeBytes,
            state: 'pending',
            detail: 'Update job queued',
            commandId: job.id,
            requestedBy: job.actor,
            downloadExpiresAt: job.downloadExpiresAt,
            createdAt: job.createdAt,
            updatedAt: job.createdAt,
          })
          .run()
        tx.insert(agentUpdateTransitions)
          .values({
            jobId: job.id,
            state: 'pending',
            detail: 'Update job queued',
            at: job.createdAt,
          })
          .run()
        tx.insert(agentCommands)
          .values({
            id: job.id,
            machineId: job.machineId,
            jobId: null,
            kind: 'agent_update',
            payload: job.payload,
            status: 'pending',
            createdAt: job.createdAt,
            expiresAt: job.downloadExpiresAt,
          })
          .run()
      }
    })
  }

  private publishPreparedJobs(prepared: PreparedAgentUpdateJob[]): void {
    if (prepared.length === 0) return
    for (const job of prepared) {
      this.audit.log(
        { type: 'user', id: job.actor },
        'agent.update.queued',
        { type: 'agent_update_job', id: job.id },
        {
          machineId: job.machineId,
          operation: job.operation,
          version: job.version,
          previousVersion: job.previousVersion,
          checksum: job.checksum,
          releaseId: job.releaseId,
        },
      )
    }
    void this.commands.dispatch().then(() => {
      for (const job of prepared) {
        const command = this.db
          .select({ status: agentCommands.status })
          .from(agentCommands)
          .where(eq(agentCommands.id, job.id))
          .get()
        if (command?.status === 'sent') {
          const current = this.requireRow(job.id)
          if (current.state === 'pending') {
            this.transitionJob(job.id, 'downloading', 'Update command dispatched to agent', {
              actor: { type: 'system', id: 'agent-updates' },
            })
          }
        }
      }
    })
  }

  private prepareJob(input: EnqueueAgentUpdateRequest & { actor: string }): PreparedAgentUpdateJob {
    assertExternalExecutionAllowed(this.config, 'agent-command')
    if (this.config.demoMode) {
      throw new AgentUpdateError(
        'demo_mode',
        'Agent updates are disabled in demonstration mode because they could modify real machines.',
        403,
      )
    }
    if (this.config.operatingMode === 'monitoring') {
      throw new AgentUpdateError(
        'operating_mode_monitoring',
        'Agent updates require the managed or provisioning operating mode',
        403,
      )
    }
    if (!this.config.managementEnabled) {
      throw new AgentUpdateError(
        'management_disabled',
        'Remote management is disabled: this installation is in monitoring-only mode',
        403,
      )
    }
    const operation: AgentUpdateOperation = input.operation
    if (operation !== 'update' && operation !== 'rollback') {
      throw new AgentUpdateError(
        'invalid_operation',
        'Update operation must be update or rollback',
        422,
      )
    }
    const machine = this.db.select().from(machines).where(eq(machines.id, input.machineId)).get()
    if (!machine) throw new AgentUpdateError('machine_not_found', 'Machine not found', 404)
    const platform = resolvePlatform({
      platform: machine.platform,
      os: machine.os,
      capabilities: machine.capabilities,
    })
    if (platform !== 'windows') {
      throw new AgentUpdateError(
        'unsupported_platform',
        'Windows agent_update.v1 transport is only available for Windows machines; Linux agents use SSH provisioning updates',
        422,
      )
    }
    const arch = normalizeMachineArchitecture(machine.architecture, platform)
    if (arch !== 'x86_64' && arch !== 'amd64' && arch !== 'x64') {
      throw new AgentUpdateError(
        'unsupported_architecture',
        'Windows agent updates require an amd64 agent',
        422,
      )
    }
    if (machine.protocolVersion !== 1) {
      throw new AgentUpdateError(
        'protocol_incompatible',
        `Agent protocol v${machine.protocolVersion ?? '?'} is not compatible with server protocol v1`,
        422,
      )
    }
    if (!machine.monitoringEnabled || machine.status === 'disabled') {
      throw new AgentUpdateError('machine_disabled', 'Machine is not accepting agent commands', 409)
    }
    if (machine.status !== 'online' && machine.status !== 'degraded') {
      throw new AgentUpdateError(
        'agent_offline',
        'Agent must be online to receive an update command',
        422,
      )
    }
    if (!machine.managementEnabled) {
      throw new AgentUpdateError(
        'machine_management_disabled',
        'Remote management is not enabled for this machine',
        422,
      )
    }
    if (!hasAgentUpdateCapability(machine.capabilities)) {
      throw new AgentUpdateError(
        'agent_update_capability_missing',
        'Agent must advertise both commands and agent_update.v1 capabilities',
        422,
      )
    }
    this.assertNoActiveWork(machine.id)

    const installedVersion = machine.agentVersion
    if (!installedVersion || !isSemVer(installedVersion)) {
      throw new AgentUpdateError(
        'agent_version_unknown',
        'Machine does not report a valid installed agent version',
        409,
      )
    }

    let targetVersion: string
    let rollbackVersion: string | null = null
    if (operation === 'update') {
      if (!input.version || input.version.length > 64 || !SEMVER_PATTERN.test(input.version)) {
        throw new AgentUpdateError(
          'invalid_version',
          'A valid target agent version is required',
          422,
        )
      }
      if (input.rollbackVersion !== undefined) {
        throw new AgentUpdateError(
          'invalid_payload',
          'Update requests must not include rollbackVersion',
          422,
        )
      }
      targetVersion = input.version
      const relation = compareSemVer(targetVersion, installedVersion)
      if (relation === 0) {
        throw new AgentUpdateError('already_current', 'The agent is already on this version', 409)
      }
      if (relation < 0) {
        throw new AgentUpdateError(
          'downgrade_not_allowed',
          'Unauthorized downgrade rejected; use the distinct rollback operation',
          422,
        )
      }
    } else {
      const previous = machine.agentPreviousVersion
      if (!previous || !isSemVer(previous)) {
        throw new AgentUpdateError(
          'rollback_unavailable',
          'No previous known-good agent version is retained for rollback',
          422,
        )
      }
      if (input.version !== undefined && input.version !== previous) {
        throw new AgentUpdateError(
          'rollback_unavailable',
          'Rollback target must match the retained previous known-good version',
          422,
        )
      }
      if (input.rollbackVersion !== undefined && input.rollbackVersion !== installedVersion) {
        throw new AgentUpdateError(
          'rollback_version_mismatch',
          'rollbackVersion must match the installed agent version',
          422,
        )
      }
      const relation = compareSemVer(previous, installedVersion)
      if (relation >= 0) {
        throw new AgentUpdateError(
          'rollback_unavailable',
          'Retained rollback version is not older than the installed version',
          422,
        )
      }
      targetVersion = previous
      rollbackVersion = installedVersion
    }

    const release = this.resolveApprovedRelease(targetVersion)
    const now = Date.now()
    const jobId = randomUUID()
    const downloadExpiresAt = now + DOWNLOAD_GRANT_TTL_MS
    const payload =
      operation === 'rollback'
        ? {
            requestId: jobId,
            version: targetVersion,
            platform: 'windows' as const,
            arch: 'amd64' as const,
            checksum: release.checksum,
            operation,
            rollbackVersion: rollbackVersion ?? installedVersion,
          }
        : {
            requestId: jobId,
            version: targetVersion,
            platform: 'windows' as const,
            arch: 'amd64' as const,
            checksum: release.checksum,
          }
    const parsedPayload = AgentUpdateCommandPayloadSchema.safeParse(payload)
    if (!parsedPayload.success) {
      throw new AgentUpdateError(
        'invalid_payload',
        'Generated agent_update payload failed strict validation',
        422,
      )
    }
    return {
      id: jobId,
      machineId: machine.id,
      releaseId: release.id,
      version: targetVersion,
      previousVersion: installedVersion,
      operation,
      checksum: release.checksum,
      sizeBytes: release.sizeBytes,
      downloadExpiresAt,
      createdAt: now,
      actor: input.actor,
      payload: parsedPayload.data as unknown as Record<string, unknown>,
    }
  }

  private assertNoActiveWork(machineId: string): void {
    const activeJob = this.db
      .select({ id: agentUpdateJobs.id })
      .from(agentUpdateJobs)
      .where(
        and(
          eq(agentUpdateJobs.machineId, machineId),
          inArray(agentUpdateJobs.state, [...AGENT_UPDATE_ACTIVE_STATES]),
        ),
      )
      .get()
    if (activeJob) {
      throw new AgentUpdateError(
        'update_in_progress',
        'Another agent update or rollback is already active for this machine',
        409,
      )
    }
    const activeProvisioning = this.db
      .select({ id: provisioningJobs.id })
      .from(provisioningJobs)
      .where(
        and(
          eq(provisioningJobs.machineId, machineId),
          inArray(provisioningJobs.status, ['queued', 'retrying', 'running', 'paused']),
        ),
      )
      .get()
    if (activeProvisioning) {
      throw new AgentUpdateError(
        'job_active',
        'A provisioning job is already active for this machine',
        409,
      )
    }
    const activeCommand = this.db
      .select({ id: agentCommands.id })
      .from(agentCommands)
      .where(
        and(
          eq(agentCommands.machineId, machineId),
          eq(agentCommands.kind, 'agent_update'),
          inArray(agentCommands.status, ['pending', 'sent']),
        ),
      )
      .get()
    if (activeCommand) {
      throw new AgentUpdateError(
        'update_in_progress',
        'An agent update command is already pending for this machine',
        409,
      )
    }
  }

  private signedMetadataCandidates(): string[] {
    const candidates: string[] = []
    const manifest = this.releases.signedManifest()
    if (manifest) candidates.push(manifest)
    for (const catalog of this.softwareUpdates.discovery.signedCatalogMetadataCandidates()) {
      candidates.push(catalog)
    }
    return [...new Set(candidates)]
  }

  /**
   * Select the first signed metadata document that contains the immutable
   * release identity. A legacy manifest may only list Linux releases while a
   * signed catalog envelope carries the Windows artifact, so never assume the
   * manifest is a superset of the catalog. Catalog candidates follow the
   * active discovery source with verified local/cached fallbacks.
   */
  private selectSignedMetadataForRelease(identity: {
    version: string
    checksum: string
    sizeBytes: number
  }): string | null {
    for (const candidate of this.signedMetadataCandidates()) {
      if (metadataContainsWindowsRelease(candidate, identity)) return candidate
    }
    return null
  }

  private resolveApprovedRelease(version: string): ReleaseRow {
    const release = this.db
      .select()
      .from(agentReleases)
      .where(
        and(
          eq(agentReleases.version, version),
          eq(agentReleases.platform, 'windows'),
          eq(agentReleases.arch, 'amd64'),
          eq(agentReleases.protocolVersion, 1),
        ),
      )
      .get()
    if (!release) {
      throw new AgentUpdateError(
        'release_not_found',
        `No approved Windows/amd64 agent release ${version} is registered`,
        404,
      )
    }
    if (!existsSync(release.artifactPath) || !this.releases.verifyArtifact(release)) {
      throw new AgentUpdateError(
        'artifact_unavailable',
        `Verified artifact for Windows agent ${version} is not available on the server`,
        409,
      )
    }
    const stored = this.softwareUpdates.discovery.listStoredEntries()
    const matchingEntries = stored.filter(
      (entry) => entry.component === 'agent' && entry.version === version,
    )
    if (matchingEntries.length > 0) {
      const entry = matchingEntries.find(
        (candidate) =>
          !candidate.revokedAt &&
          candidate.artifacts.some(
            (artifact) =>
              artifact.platform === 'windows' &&
              artifact.architecture === 'amd64' &&
              artifact.checksum === release.checksum &&
              artifact.sizeBytes === release.sizeBytes,
          ),
      )
      if (!entry) {
        throw new AgentUpdateError(
          'release_not_approved',
          `Agent release ${version} is not approved for Windows/amd64 in the verified catalog`,
          409,
        )
      }
      if (
        entry.protocolRange &&
        (1 < entry.protocolRange.minimum || 1 > entry.protocolRange.maximum)
      ) {
        throw new AgentUpdateError(
          'protocol_incompatible',
          `Agent release ${version} is not compatible with protocol v1`,
          422,
        )
      }
    }
    const identity = {
      version,
      checksum: release.checksum,
      sizeBytes: release.sizeBytes,
    }
    const metadataCandidates = this.signedMetadataCandidates()
    if (
      metadataCandidates.some((candidate) => metadataContainsWindowsRelease(candidate, identity))
    ) {
      return release
    }
    if (metadataCandidates.length === 0) {
      throw new AgentUpdateError(
        'signed_metadata_unavailable',
        'No signed agent release metadata is available on the server; configure the release signing public key',
        409,
      )
    }
    throw new AgentUpdateError(
      'signed_metadata_missing_release',
      `Signed release metadata does not contain approved Windows/amd64 agent ${version}`,
      409,
    )
  }

  listJobs(limit = 100): AgentUpdateJobDTO[] {
    const safeLimit = Number.isFinite(limit) ? Math.floor(Math.min(Math.max(limit, 1), 200)) : 100
    const rows = this.db
      .select()
      .from(agentUpdateJobs)
      .orderBy(desc(agentUpdateJobs.createdAt))
      .limit(safeLimit)
      .all()
    const names = new Map(
      this.db
        .select({ id: machines.id, name: machines.displayName })
        .from(machines)
        .all()
        .map((row) => [row.id, row.name] as const),
    )
    return rows.map((row) => this.dto(row, names.get(row.machineId) ?? null))
  }

  getJob(id: string): AgentUpdateJobDTO {
    const row = this.requireRow(id)
    const machine = this.db
      .select({ name: machines.displayName })
      .from(machines)
      .where(eq(machines.id, row.machineId))
      .get()
    return this.dto(row, machine?.name ?? null)
  }

  transitions(jobId: string): AgentUpdateTransitionDTO[] {
    this.requireRow(jobId)
    return this.db
      .select()
      .from(agentUpdateTransitions)
      .where(eq(agentUpdateTransitions.jobId, jobId))
      .orderBy(agentUpdateTransitions.id)
      .all()
      .map((row) => ({
        id: row.id,
        jobId: row.jobId,
        state: row.state as AgentUpdateJobState,
        detail: row.detail,
        at: row.at,
      }))
  }

  activeJobForMachine(machineId: string): JobRow | null {
    return (
      this.db
        .select()
        .from(agentUpdateJobs)
        .where(
          and(
            eq(agentUpdateJobs.machineId, machineId),
            inArray(agentUpdateJobs.state, [...AGENT_UPDATE_ACTIVE_STATES]),
          ),
        )
        .orderBy(desc(agentUpdateJobs.createdAt))
        .get() ?? null
    )
  }

  onCommandCompletion(completion: AgentCommandCompletion): void {
    if (completion.kind !== 'agent_update') return
    const job = this.db
      .select()
      .from(agentUpdateJobs)
      .where(
        and(
          eq(agentUpdateJobs.commandId, completion.requestId),
          eq(agentUpdateJobs.machineId, completion.machineId),
        ),
      )
      .get()
    if (!job || isAgentUpdateTerminal(job.state)) return
    if (completion.ok) {
      this.commandRetryAttempts.delete(job.id)
      if (job.state === 'pending' || job.state === 'downloading') {
        this.transitionJob(
          job.id,
          'verifying',
          'Agent verified and staged the update for the privileged helper',
          { actor: { type: 'agent', id: completion.machineId } },
        )
      }
      return
    }
    if (isRetryableAgentUpdateBusyError(completion.error)) {
      const earlyState =
        job.state === 'pending' || job.state === 'downloading' || job.state === 'verifying'
      if (earlyState) {
        const outcome = this.handleBusyCommandRetry(job, completion.error, Date.now())
        if (outcome === 'scheduled') return
        if (outcome === 'expired') {
          this.transitionJob(job.id, 'failed', 'Agent update command expired before completion', {
            actor: { type: 'agent', id: completion.machineId },
          })
          return
        }
      }
      this.commandRetryAttempts.delete(job.id)
      this.logger.warn('agent_update.busy_rejection_ignored', {
        jobId: job.id,
        machineId: completion.machineId,
        state: job.state,
        error: sanitizeDetail(completion.error),
      })
      return
    }
    if (isDuplicateUpdateReplayError(completion.error)) {
      this.commandRetryAttempts.delete(job.id)
      this.logger.warn('agent_update.replay_rejection_ignored', {
        jobId: job.id,
        machineId: completion.machineId,
        state: job.state,
        error: sanitizeDetail(completion.error),
      })
      return
    }
    this.commandRetryAttempts.delete(job.id)
    if (job.state === 'pending' || job.state === 'downloading' || job.state === 'verifying') {
      this.transitionJob(
        job.id,
        'failed',
        sanitizeDetail(completion.error ?? 'Agent rejected the update command'),
        { actor: { type: 'agent', id: completion.machineId } },
      )
    }
  }

  /**
   * Retries a command rejected only because the agent/helper has not finished
   * a previous update or confirmation yet. The same command/request identity
   * and payload are reused so replays stay idempotent; exponential backoff is
   * bounded by the original command expiry.
   */
  private handleBusyCommandRetry(
    job: JobRow,
    error: string | null,
    now: number,
  ): 'scheduled' | 'expired' | 'unavailable' {
    if (!job.commandId) return 'unavailable'
    const command = this.db
      .select()
      .from(agentCommands)
      .where(eq(agentCommands.id, job.commandId))
      .get()
    if (!command || command.machineId !== job.machineId || command.status !== 'failed') {
      return 'unavailable'
    }
    if (command.expiresAt <= now || command.expiresAt <= Date.now()) return 'expired'
    const attempt = (this.commandRetryAttempts.get(job.id) ?? 0) + 1
    const delayMs = Math.min(
      COMMAND_RETRY_BASE_MS * 2 ** Math.min(attempt - 1, 5),
      COMMAND_RETRY_MAX_MS,
    )
    const scheduled = this.commands.scheduleRetry({
      machineId: job.machineId,
      commandId: command.id,
      delayMs,
    })
    if (!scheduled) {
      return command.expiresAt <= Date.now() ? 'expired' : 'unavailable'
    }
    this.commandRetryAttempts.set(job.id, attempt)
    this.logger.warn('agent_update.command_retry_scheduled', {
      jobId: job.id,
      machineId: job.machineId,
      operation: job.operation,
      version: job.version,
      attempt,
      retryInMs: delayMs,
      error: sanitizeDetail(error),
    })
    return 'scheduled'
  }

  private ensureFailedUpdateBaseline(
    machineId: string,
    agentVersion: string,
    at = Date.now(),
  ): void {
    const machine = this.db.select().from(machines).where(eq(machines.id, machineId)).get()
    if (!machine) return
    const failedJobs = this.db
      .select({ previousVersion: agentUpdateJobs.previousVersion })
      .from(agentUpdateJobs)
      .where(
        and(
          eq(agentUpdateJobs.machineId, machineId),
          eq(agentUpdateJobs.operation, 'update'),
          eq(agentUpdateJobs.version, agentVersion),
          eq(agentUpdateJobs.state, 'failed'),
        ),
      )
      .all()
    let candidate: string | null = null
    for (const job of failedJobs) {
      const previous = job.previousVersion
      if (!previous || !isSemVer(previous)) continue
      if (candidate === null) {
        candidate = previous
        continue
      }
      try {
        if (compareSemVer(previous, candidate) > 0) candidate = previous
      } catch {
        // Ignore malformed historical baseline candidates.
      }
    }
    if (!candidate) return
    if (!shouldReplaceAgentPreviousVersion(machine.agentPreviousVersion, candidate)) return
    this.db
      .update(machines)
      .set({ agentPreviousVersion: candidate, updatedAt: at })
      .where(eq(machines.id, machineId))
      .run()
    this.bus.emit('machine.changed', { machineId })
  }

  handleAnnouncement(input: {
    machineId: string
    agentVersion: string
    report?: {
      requestId: string
      state: string
      version: string
      detail?: string
    } | null
    at?: number
  }): AgentUpdateJobDTO | null {
    const now = input.at ?? Date.now()
    this.ensureFailedUpdateBaseline(input.machineId, input.agentVersion, now)
    const report = input.report
    if (report) {
      const job = this.db
        .select()
        .from(agentUpdateJobs)
        .where(
          and(
            eq(agentUpdateJobs.id, report.requestId),
            eq(agentUpdateJobs.machineId, input.machineId),
          ),
        )
        .get()
      if (!job) return null
      if (isAgentUpdateTerminal(job.state)) return this.dto(job)
      if (!REQUEST_ID_PATTERN.test(report.requestId)) return this.dto(job)
      if (report.version !== job.version) {
        this.logger.warn('agent_update.report_version_mismatch', {
          jobId: job.id,
          machineId: input.machineId,
          reportedVersion: report.version,
          expectedVersion: job.version,
        })
        return this.dto(job)
      }
      if (!(AGENT_UPDATE_ALL_STATES as readonly string[]).includes(report.state)) {
        return this.dto(job)
      }
      const nextState = report.state as AgentUpdateJobState
      if (nextState === 'completed' && job.operation !== 'update') {
        this.logger.warn('agent_update.invalid_terminal_state', {
          jobId: job.id,
          machineId: input.machineId,
          operation: job.operation,
          reportedState: nextState,
        })
        return this.dto(job)
      }
      if (nextState === 'completed' && input.agentVersion !== job.version) {
        this.logger.warn('agent_update.completion_version_mismatch', {
          jobId: job.id,
          machineId: input.machineId,
          reportedAgentVersion: input.agentVersion,
          expectedVersion: job.version,
        })
        return this.dto(job)
      }
      if (nextState === 'rolled_back') {
        const expected = job.operation === 'rollback' ? job.version : (job.previousVersion ?? '')
        if (!expected || input.agentVersion !== expected) {
          this.logger.warn('agent_update.rollback_version_mismatch', {
            jobId: job.id,
            machineId: input.machineId,
            reportedAgentVersion: input.agentVersion,
            expectedVersion: expected,
          })
          return this.dto(job)
        }
      }
      const actor: AuditActor = { type: 'agent', id: input.machineId }
      let current = job
      if (nextState !== current.state) {
        if (!this.canTransition(current.state as AgentUpdateJobState, nextState)) {
          return this.dto(current)
        }
        const updated = this.transitionJob(job.id, nextState, sanitizeDetail(report.detail), {
          actor,
          at: now,
          installedAgentVersion: input.agentVersion,
        })
        if (isAgentUpdateTerminal(nextState)) return updated
        current = this.requireRow(job.id)
      }
      // The helper may persist restarting/installing and start the new agent
      // just before it writes awaiting_confirmation. The authenticated new
      // version announcement is enough to advance to the pre-confirmation
      // state; hello_ok delivery then confirms the job.
      if (
        current.state !== 'awaiting_confirmation' &&
        current.state !== 'rolling_back' &&
        input.agentVersion === current.version
      ) {
        return this.transitionJob(
          job.id,
          'awaiting_confirmation',
          awaitingConfirmationDetail(input.agentVersion),
          { actor, at: now },
        )
      }
      return this.dto(current)
    }
    const active = this.activeJobForMachine(input.machineId)
    if (
      active &&
      active.state !== 'awaiting_confirmation' &&
      active.state !== 'rolling_back' &&
      input.agentVersion === active.version
    ) {
      return this.transitionJob(
        active.id,
        'awaiting_confirmation',
        awaitingConfirmationDetail(input.agentVersion),
        { actor: { type: 'agent', id: input.machineId }, at: now },
      )
    }
    return active ? this.dto(active) : null
  }

  /**
   * Called after hello_ok was successfully delivered to an authenticated agent.
   * This is the server-side confirmation the privileged helper waits for; the
   * agent writes its durable confirmation file after receiving hello_ok.
   */
  confirmAgentSession(
    machineId: string,
    agentVersion: string,
    at = Date.now(),
  ): AgentUpdateJobDTO | null {
    const active = this.activeJobForMachine(machineId)
    if (!active) return null
    if (active.state === 'rolling_back') return this.dto(active)
    if (agentVersion !== active.version) return this.dto(active)
    if (active.state !== 'awaiting_confirmation') {
      this.transitionJob(
        active.id,
        'awaiting_confirmation',
        awaitingConfirmationDetail(agentVersion),
        { actor: { type: 'agent', id: machineId }, at },
      )
    }
    const rollback = active.operation === 'rollback'
    return this.transitionJob(
      active.id,
      rollback ? 'rolled_back' : 'completed',
      rollback
        ? `Server confirmed rollback to agent version ${active.version} connected`
        : `Server confirmed agent version ${active.version} connected`,
      { actor: { type: 'system', id: 'agent-updates' }, at },
    )
  }

  private canTransition(current: AgentUpdateJobState, next: AgentUpdateJobState): boolean {
    if (isAgentUpdateTerminal(current)) return false
    if (current === next) return false
    if (next === 'rolling_back') {
      // The privileged helper may begin rolling back before the server has
      // observed the intermediate installing/restarting announcements.
      return !isAgentUpdateTerminal(current)
    }
    if (current === 'rolling_back') {
      return next === 'rolled_back' || next === 'failed'
    }
    if (isAgentUpdateTerminal(next)) return true
    if (next === 'awaiting_confirmation') return true
    if (
      next === 'installing' ||
      next === 'restarting' ||
      next === 'verifying' ||
      next === 'downloading' ||
      next === 'pending'
    ) {
      return linearRank(next) >= linearRank(current)
    }
    return true
  }

  reconcileJob(jobId: string, actor = 'system', now = Date.now()): AgentUpdateJobDTO {
    const job = this.requireRow(jobId)
    const machine = this.db.select().from(machines).where(eq(machines.id, job.machineId)).get()
    const auditActor: AuditActor =
      actor === 'system' ? { type: 'system', id: 'agent-updates' } : { type: 'user', id: actor }
    if (isAgentUpdateTerminal(job.state)) {
      if (job.state === 'failed' && machine && machine.agentVersion === job.version) {
        this.ensureFailedUpdateBaseline(job.machineId, job.version, now)
      }
      return this.dto(job)
    }
    if (!machine) {
      return this.transitionJob(job.id, 'failed', 'Machine no longer exists', {
        actor: auditActor,
        at: now,
      })
    }
    if (
      POST_INSTALL_STATES.includes(job.state as AgentUpdateJobState) &&
      job.updatedAt <= now - AGENT_UPDATE_CONFIRMATION_TIMEOUT_MS
    ) {
      return this.transitionJob(
        job.id,
        'failed',
        job.operation === 'rollback'
          ? 'Server confirmation timed out before the agent reported rollback completion'
          : 'Server confirmation timed out before the agent reported update completion',
        {
          actor: auditActor,
          at: now,
          installedAgentVersion: machine.agentVersion ?? undefined,
        },
      )
    }
    const online = machine.status === 'online' || machine.status === 'degraded'
    if (
      online &&
      machine.agentVersion === job.version &&
      AGENT_UPDATE_ACTIVE_STATES.includes(job.state as AgentUpdateJobState) &&
      job.state !== 'rolling_back'
    ) {
      const rollback = job.operation === 'rollback'
      const terminalState = rollback ? 'rolled_back' : 'completed'
      const updated = this.transitionJob(
        job.id,
        terminalState,
        rollback
          ? `Server confirmed rollback to agent version ${job.version} is connected`
          : `Server confirmed agent version ${job.version} is connected`,
        { actor: auditActor, at: now },
      )
      this.audit.log(
        auditActor,
        'agent.update.reconciled',
        { type: 'agent_update_job', id: job.id },
        { machineId: job.machineId, version: job.version, state: terminalState },
      )
      return updated
    }
    if (job.commandId && ['pending', 'downloading', 'verifying'].includes(job.state)) {
      const command = this.db
        .select()
        .from(agentCommands)
        .where(eq(agentCommands.id, job.commandId))
        .get()
      if (!command) {
        return this.transitionJob(job.id, 'failed', 'Update command record is missing', {
          actor: auditActor,
          at: now,
          installedAgentVersion: machine.agentVersion ?? undefined,
        })
      }
      if (command.status === 'failed' || command.status === 'cancelled') {
        if (command.status === 'failed' && isRetryableAgentUpdateBusyError(command.error)) {
          const outcome = this.handleBusyCommandRetry(job, command.error, now)
          if (outcome === 'scheduled') return this.dto(job)
          if (outcome === 'expired') {
            return this.transitionJob(
              job.id,
              'failed',
              'Agent update command expired before completion',
              {
                actor: auditActor,
                at: now,
                installedAgentVersion: machine.agentVersion ?? undefined,
              },
            )
          }
          return this.dto(job)
        }
        if (command.status === 'failed' && isDuplicateUpdateReplayError(command.error)) {
          if (command.expiresAt <= now) {
            return this.transitionJob(
              job.id,
              'failed',
              'Agent update job became stale without agent confirmation',
              {
                actor: auditActor,
                at: now,
                installedAgentVersion: machine.agentVersion ?? undefined,
              },
            )
          }
          return this.dto(job)
        }
        return this.transitionJob(
          job.id,
          'failed',
          sanitizeDetail(command.error ?? 'Agent update command failed'),
          {
            actor: auditActor,
            at: now,
            installedAgentVersion: machine.agentVersion ?? undefined,
          },
        )
      }
      if (['pending', 'sent'].includes(command.status) && command.expiresAt < now) {
        return this.transitionJob(
          job.id,
          'failed',
          'Agent update command expired before completion',
          {
            actor: auditActor,
            at: now,
            installedAgentVersion: machine.agentVersion ?? undefined,
          },
        )
      }
    }
    if (job.updatedAt <= now - STALE_JOB_AGE_MS) {
      return this.transitionJob(
        job.id,
        'failed',
        'Agent update job became stale without agent confirmation',
        {
          actor: auditActor,
          at: now,
          installedAgentVersion: machine.agentVersion ?? undefined,
        },
      )
    }
    return this.dto(job)
  }

  serveMetadata(requestId: string, machineId: string): string {
    const job = this.authorizeDownload(requestId, machineId)
    const release = this.requireReleaseForJob(job)
    const metadata = this.selectSignedMetadataForRelease({
      version: release.version,
      checksum: release.checksum,
      sizeBytes: release.sizeBytes,
    })
    if (!metadata) {
      throw new AgentUpdateError(
        'signed_metadata_unavailable',
        'Signed release metadata is unavailable for this update job',
        503,
      )
    }
    return metadata
  }

  serveArtifact(
    requestId: string,
    machineId: string,
  ): { artifactPath: string; version: string; checksum: string; sizeBytes: number } {
    const job = this.authorizeDownload(requestId, machineId)
    const release = this.requireReleaseForJob(job)
    if (!existsSync(release.artifactPath) || !this.releases.verifyArtifact(release)) {
      throw new AgentUpdateError(
        'artifact_unavailable',
        'Approved agent artifact failed integrity verification',
        503,
      )
    }
    return {
      artifactPath: release.artifactPath,
      version: release.version,
      checksum: release.checksum,
      sizeBytes: release.sizeBytes,
    }
  }

  private authorizeDownload(requestId: string, machineId: string): JobRow {
    if (this.config.demoMode) {
      throw new AgentUpdateError(
        'demo_mode',
        'Agent update downloads are disabled in demonstration mode',
        403,
      )
    }
    if (this.config.operatingMode === 'monitoring') {
      throw new AgentUpdateError(
        'operating_mode_monitoring',
        'Agent updates require the managed or provisioning operating mode',
        403,
      )
    }
    if (!this.config.managementEnabled) {
      throw new AgentUpdateError(
        'management_disabled',
        'Remote management is disabled: this installation is in monitoring-only mode',
        403,
      )
    }
    if (!REQUEST_ID_PATTERN.test(requestId)) {
      throw new AgentUpdateError('update_not_found', 'Update job not found', 404)
    }
    const job = this.db
      .select()
      .from(agentUpdateJobs)
      .where(eq(agentUpdateJobs.id, requestId))
      .get()
    if (!job || job.machineId !== machineId) {
      throw new AgentUpdateError('update_not_found', 'Update job not found', 404)
    }
    if (isAgentUpdateTerminal(job.state)) {
      throw new AgentUpdateError('update_not_active', 'Update job is no longer active', 409)
    }
    if (!AGENT_UPDATE_ACTIVE_STATES.includes(job.state as AgentUpdateJobState)) {
      throw new AgentUpdateError('update_not_active', 'Update job is not active', 409)
    }
    if (Date.now() > job.downloadExpiresAt) {
      throw new AgentUpdateError(
        'download_grant_expired',
        'The short-lived machine-bound download grant expired',
        409,
      )
    }
    if (job.platform !== 'windows' || job.arch !== 'amd64') {
      throw new AgentUpdateError('invalid_payload', 'Unsupported update job target', 422)
    }
    const machine = this.db.select().from(machines).where(eq(machines.id, machineId)).get()
    if (!machine) {
      throw new AgentUpdateError('update_not_found', 'Machine for update job not found', 404)
    }
    if (!machine.monitoringEnabled || machine.status === 'disabled') {
      throw new AgentUpdateError('machine_disabled', 'Machine is not accepting agent commands', 409)
    }
    if (!machine.managementEnabled) {
      throw new AgentUpdateError(
        'machine_management_disabled',
        'Remote management is not enabled for this machine',
        422,
      )
    }
    const platform = resolvePlatform({
      platform: machine.platform,
      os: machine.os,
      capabilities: machine.capabilities,
    })
    if (platform !== 'windows') {
      throw new AgentUpdateError(
        'unsupported_platform',
        'Windows agent_update.v1 transport is only available for Windows machines; Linux agents use SSH provisioning updates',
        422,
      )
    }
    const arch = normalizeMachineArchitecture(machine.architecture, platform)
    if (arch !== 'x86_64' && arch !== 'amd64' && arch !== 'x64') {
      throw new AgentUpdateError(
        'unsupported_architecture',
        'Windows agent updates require an amd64 agent',
        422,
      )
    }
    if (machine.protocolVersion !== 1) {
      throw new AgentUpdateError(
        'protocol_incompatible',
        `Agent protocol v${machine.protocolVersion ?? '?'} is not compatible with server protocol v1`,
        422,
      )
    }
    return job
  }

  private requireReleaseForJob(job: JobRow): ReleaseRow {
    const release = this.db
      .select()
      .from(agentReleases)
      .where(eq(agentReleases.id, job.releaseId))
      .get()
    if (!release) {
      throw new AgentUpdateError(
        'release_identity_mismatch',
        'Update job release identity no longer matches an approved immutable release',
        409,
      )
    }
    if (
      release.platform !== 'windows' ||
      release.arch !== 'amd64' ||
      release.version !== job.version ||
      release.checksum !== job.checksum ||
      release.sizeBytes !== job.sizeBytes ||
      release.protocolVersion !== 1
    ) {
      throw new AgentUpdateError(
        'release_identity_mismatch',
        'Update job release identity no longer matches an approved immutable release',
        409,
      )
    }
    return release
  }

  private transitionJob(
    jobId: string,
    nextState: AgentUpdateJobState,
    detail: string | null,
    options: { actor?: AuditActor; at?: number; installedAgentVersion?: string } = {},
  ): AgentUpdateJobDTO {
    const now = options.at ?? Date.now()
    const actor = options.actor ?? { type: 'system', id: 'agent-updates' }
    const current = this.requireRow(jobId)
    if (isAgentUpdateTerminal(current.state)) return this.dto(current)
    const sanitized = sanitizeDetail(detail)
    const terminal = isAgentUpdateTerminal(nextState)
    const failedAfterInstall =
      terminal &&
      nextState === 'failed' &&
      current.operation === 'update' &&
      options.installedAgentVersion === current.version &&
      current.previousVersion !== null
    this.db.transaction((tx) => {
      const update: Partial<typeof agentUpdateJobs.$inferInsert> = {
        state: nextState,
        detail: sanitized,
        updatedAt: now,
      }
      if (terminal) {
        update.completedAt = now
        if (nextState === 'completed' || nextState === 'rolled_back') update.confirmedAt = now
      }
      tx.update(agentUpdateJobs).set(update).where(eq(agentUpdateJobs.id, jobId)).run()
      tx.insert(agentUpdateTransitions)
        .values({ jobId, state: nextState, detail: sanitized, at: now })
        .run()
      if (
        ((terminal && nextState === 'completed' && current.operation === 'update') ||
          failedAfterInstall) &&
        current.previousVersion
      ) {
        const machine = tx
          .select({ agentPreviousVersion: machines.agentPreviousVersion })
          .from(machines)
          .where(eq(machines.id, current.machineId))
          .get()
        if (
          shouldReplaceAgentPreviousVersion(machine?.agentPreviousVersion, current.previousVersion)
        ) {
          tx.update(machines)
            .set({ agentPreviousVersion: current.previousVersion, updatedAt: now })
            .where(eq(machines.id, current.machineId))
            .run()
        }
      }
      if (terminal && nextState === 'rolled_back') {
        tx.update(machines)
          .set({ agentPreviousVersion: null, updatedAt: now })
          .where(eq(machines.id, current.machineId))
          .run()
      }
    })
    if (terminal) {
      this.commandRetryAttempts.delete(jobId)
      if (current.commandId) {
        this.commands.cancelForJob(
          current.machineId,
          current.commandId,
          `Update job ${nextState} before the command completed`,
        )
      }
    }
    this.audit.log(
      actor,
      'agent.update.state_changed',
      { type: 'agent_update_job', id: jobId },
      {
        machineId: current.machineId,
        operation: current.operation,
        version: current.version,
        from: current.state,
        to: nextState,
        detail: sanitized,
      },
    )
    if (terminal) {
      const terminalAction =
        nextState === 'completed'
          ? 'agent.update.completed'
          : nextState === 'rolled_back'
            ? 'agent.update.rolled_back'
            : 'agent.update.failed'
      this.audit.log(
        actor,
        terminalAction,
        { type: 'agent_update_job', id: jobId },
        {
          machineId: current.machineId,
          operation: current.operation,
          version: current.version,
          detail: sanitized,
        },
      )
      this.bus.emit('machine.changed', { machineId: current.machineId })
    }
    const updated = this.requireRow(jobId)
    return this.dto(updated)
  }

  private requireRow(id: string): JobRow {
    const row = this.db.select().from(agentUpdateJobs).where(eq(agentUpdateJobs.id, id)).get()
    if (!row) throw new AgentUpdateError('update_not_found', 'Update job not found', 404)
    return row
  }

  private dto(row: JobRow, machineName?: string | null): AgentUpdateJobDTO {
    return {
      id: row.id,
      machineId: row.machineId,
      ...(machineName !== undefined ? { machineName } : {}),
      releaseId: row.releaseId,
      version: row.version,
      previousVersion: row.previousVersion,
      operation: row.operation as AgentUpdateOperation,
      platform: 'windows',
      arch: 'amd64',
      checksum: row.checksum,
      sizeBytes: row.sizeBytes,
      state: row.state as AgentUpdateJobState,
      detail: row.detail,
      commandId: row.commandId,
      requestedBy: row.requestedBy,
      downloadExpiresAt: row.downloadExpiresAt,
      confirmedAt: row.confirmedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      completedAt: row.completedAt,
    }
  }
}

export type { MachineRow, ReleaseRow }
