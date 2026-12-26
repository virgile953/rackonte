import { randomUUID } from 'node:crypto'
import type { AppDatabase } from '@monitoring/database'
import {
  agentCommands,
  machines,
  maintenanceSuppressions,
  provisioningJobs,
} from '@monitoring/database'
import type { AgentCommandKind, ServerToAgentMessage } from '@monitoring/protocol'
import { AgentUpdateCommandPayloadSchema, serverCommand } from '@monitoring/protocol'
import { AGENT_UPDATE_CAPABILITY } from '@monitoring/shared'
import { and, asc, eq, inArray, isNull, lt } from 'drizzle-orm'
import type { AppConfig } from '../config.ts'
import { changesOf } from '../db-utils.ts'
import type { EventBus } from '../events.ts'
import type { Logger } from '../logger.ts'
import { assertExternalExecutionAllowed, externalExecutionAllowed } from './execution.ts'
import { normalizeMachineArchitecture, resolvePlatform } from './platform.ts'

type Sender = (machineId: string, message: ServerToAgentMessage) => boolean
export interface AgentCommandCompletion {
  machineId: string
  requestId: string
  kind: string
  payload: Record<string, unknown>
  ok: boolean
  result: Record<string, unknown> | null
  error: string | null
}
type CompletionListener = (completion: AgentCommandCompletion) => void
type CommandWaiter = {
  resolve: (completion: AgentCommandCompletion) => void
  timer: ReturnType<typeof setTimeout>
}
type Step = {
  key: string
  label: string
  status: 'pending' | 'running' | 'completed' | 'failed' | 'skipped'
  detail: string | null
  at: number | null
}

const COMMAND_DEADLINE_MS = 45_000
const SENT_RETRY_MS = 15_000

/** Durable bridge between HTTP operations and unprivileged agent WebSockets. */
export class AgentCommandService {
  private sender: Sender | null = null
  private completionListener: CompletionListener | null = null
  private readonly completionListeners = new Set<CompletionListener>()
  private readonly waiters = new Map<string, CommandWaiter>()
  private readonly retryTimers = new Set<ReturnType<typeof setTimeout>>()
  private timer: ReturnType<typeof setInterval> | null = null
  private busy = false

  constructor(
    private readonly db: AppDatabase,
    private readonly bus: EventBus,
    private readonly logger: Logger,
    private readonly config: Pick<AppConfig, 'demoMode'> &
      Partial<Pick<AppConfig, 'managementEnabled' | 'operatingMode'>>,
  ) {}

  private globalManagementEnabled(): boolean {
    if (this.config.operatingMode === 'monitoring') return false
    return this.config.managementEnabled !== false
  }

  attach(sender: Sender): void {
    this.sender = sender
  }

  /**
   * Observes terminal command outcomes (success, agent error or deadline). The
   * listener must not throw; failures are logged and never block the queue.
   */
  onComplete(listener: CompletionListener): void {
    this.completionListener = listener
  }

  /** Adds an independent completion observer without replacing existing ones. */
  addCompletionListener(listener: CompletionListener): void {
    this.completionListeners.add(listener)
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.dispatch(), 2_000)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    for (const timer of this.retryTimers) clearTimeout(timer)
    this.retryTimers.clear()
  }

  enqueue(input: {
    id?: string
    machineId: string
    kind: AgentCommandKind
    payload?: Record<string, unknown>
    jobId?: string | null
    expiresAt?: number
  }): string {
    assertExternalExecutionAllowed(this.config, 'agent-command')
    const id = input.id ?? randomUUID()
    const now = Date.now()
    this.db
      .insert(agentCommands)
      .values({
        id,
        machineId: input.machineId,
        jobId: input.jobId ?? null,
        kind: input.kind,
        payload: input.payload ?? {},
        status: 'pending',
        createdAt: now,
        expiresAt: input.expiresAt ?? now + COMMAND_DEADLINE_MS,
      })
      .run()
    return id
  }

  /**
   * Enqueues a command, sends it immediately when possible and resolves with
   * its terminal outcome. The command row remains durable for audit/retry.
   */
  async execute(input: {
    machineId: string
    kind: AgentCommandKind
    payload?: Record<string, unknown>
    jobId?: string | null
    timeoutMs?: number
  }): Promise<AgentCommandCompletion> {
    const timeoutMs = Math.max(1_000, input.timeoutMs ?? COMMAND_DEADLINE_MS)
    const id = this.enqueue({
      machineId: input.machineId,
      kind: input.kind,
      payload: input.payload,
      jobId: input.jobId,
      expiresAt: Date.now() + timeoutMs,
    })
    const promise = new Promise<AgentCommandCompletion>((resolve) => {
      const timer = setTimeout(() => {
        this.finish(id, false, null, 'Agent did not acknowledge the command before its deadline')
      }, timeoutMs)
      this.waiters.set(id, { resolve, timer })
    })
    await this.dispatch()
    const row = this.db
      .select({ status: agentCommands.status })
      .from(agentCommands)
      .where(eq(agentCommands.id, id))
      .get()
    if (row?.status === 'pending') {
      this.finish(id, false, null, 'Agent is not connected')
    }
    return promise
  }

  async dispatch(): Promise<void> {
    if (!externalExecutionAllowed(this.config)) return
    if (this.busy) return
    this.busy = true
    try {
      const now = Date.now()
      const expired = this.db
        .select()
        .from(agentCommands)
        .where(
          and(inArray(agentCommands.status, ['pending', 'sent']), lt(agentCommands.expiresAt, now)),
        )
        .all()
      for (const command of expired) {
        this.finish(
          command.id,
          false,
          null,
          'Agent did not acknowledge the command before its deadline',
        )
      }

      const due = this.db
        .select()
        .from(agentCommands)
        .where(inArray(agentCommands.status, ['pending', 'sent']))
        .orderBy(asc(agentCommands.createdAt))
        .limit(20)
        .all()
      for (const command of due) {
        if (command.status === 'sent' && command.sentAt && now - command.sentAt < SENT_RETRY_MS) {
          continue
        }
        // Pending commands with a future sentAt are delayed retries; keep the
        // backoff deadline across reconnect/restart instead of resending early.
        if (command.status === 'pending' && command.sentAt !== null && command.sentAt > now) {
          continue
        }
        const machine = this.db
          .select({
            status: machines.status,
            monitoringEnabled: machines.monitoringEnabled,
            managementEnabled: machines.managementEnabled,
            capabilities: machines.capabilities,
            platform: machines.platform,
            os: machines.os,
            architecture: machines.architecture,
          })
          .from(machines)
          .where(eq(machines.id, command.machineId))
          .get()
        if (!machine?.monitoringEnabled || machine.status === 'disabled') {
          this.finish(command.id, false, null, 'Machine is not accepting agent commands')
          continue
        }
        const capabilities = machine.capabilities ?? []
        if (command.kind === 'agent_update') {
          const validated = AgentUpdateCommandPayloadSchema.safeParse(command.payload ?? {})
          if (!validated.success) {
            this.finish(command.id, false, null, 'Invalid agent_update payload')
            continue
          }
        }
        if (
          command.kind === 'agent_update' &&
          (!capabilities.includes('commands') || !capabilities.includes(AGENT_UPDATE_CAPABILITY))
        ) {
          this.finish(
            command.id,
            false,
            null,
            `Agent does not advertise ${AGENT_UPDATE_CAPABILITY}`,
          )
          continue
        }
        if (command.kind === 'agent_update') {
          if (!this.globalManagementEnabled()) {
            this.finish(
              command.id,
              false,
              null,
              'Agent update requires remote management to be enabled on the server',
            )
            continue
          }
          const platform = resolvePlatform({
            platform: machine.platform,
            os: machine.os,
            capabilities,
          })
          if (
            platform !== 'windows' ||
            !machine.managementEnabled ||
            normalizeMachineArchitecture(machine.architecture, platform) !== 'x86_64'
          ) {
            this.finish(
              command.id,
              false,
              null,
              'Agent update requires a managed Windows amd64 agent',
            )
            continue
          }
        }
        if (
          command.kind === 'self_uninstall' &&
          (!capabilities.includes('commands') || !capabilities.includes('self-uninstall'))
        ) {
          this.finish(command.id, false, null, 'Agent does not advertise self-uninstall capability')
          continue
        }
        if (command.kind === 'self_uninstall') {
          if (!this.globalManagementEnabled()) {
            this.finish(
              command.id,
              false,
              null,
              'Self-uninstall requires remote management to be enabled on the server',
            )
            continue
          }
          const platform = resolvePlatform({
            platform: machine.platform,
            os: machine.os,
            capabilities,
          })
          if (platform === 'windows' && !machine.managementEnabled) {
            this.finish(
              command.id,
              false,
              null,
              'Self-uninstall requires remote management to be enabled for this Windows machine',
            )
            continue
          }
        }
        const sent = this.sender?.(
          command.machineId,
          serverCommand({
            requestId: command.id,
            command: command.kind as AgentCommandKind,
            payload: (command.payload ?? {}) as Record<string, unknown>,
            deadline: command.expiresAt,
          }),
        )
        if (sent) {
          this.db
            .update(agentCommands)
            .set({ status: 'sent', sentAt: now })
            .where(and(eq(agentCommands.id, command.id), eq(agentCommands.status, 'pending')))
            .run()
        }
      }
    } catch (error) {
      this.logger.error('agent_command.dispatch_failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    } finally {
      this.busy = false
    }
  }

  complete(
    machineId: string,
    requestId: string,
    ok: boolean,
    result: Record<string, unknown> | null,
    error: string | null,
  ): boolean {
    const command = this.db
      .select()
      .from(agentCommands)
      .where(and(eq(agentCommands.id, requestId), eq(agentCommands.machineId, machineId)))
      .get()
    if (!command || !['pending', 'sent'].includes(command.status)) return false
    this.finish(command.id, ok, result, error)
    return true
  }

  onDisconnect(machineId: string): void {
    this.db
      .update(agentCommands)
      .set({ status: 'pending', sentAt: null })
      .where(and(eq(agentCommands.machineId, machineId), eq(agentCommands.status, 'sent')))
      .run()
  }

  pendingFor(machineId: string): void {
    this.db
      .update(agentCommands)
      .set({ status: 'pending', sentAt: null })
      .where(and(eq(agentCommands.machineId, machineId), eq(agentCommands.status, 'sent')))
      .run()
    void this.dispatch()
  }

  /**
   * Requeues a terminally failed command after a bounded delay. While pending,
   * sentAt stores the earliest eligible dispatch time so the delay survives
   * reconnects/restarts; the command's original expiry still bounds retries.
   */
  scheduleRetry(input: { machineId: string; commandId: string; delayMs: number }): boolean {
    const command = this.db
      .select()
      .from(agentCommands)
      .where(
        and(eq(agentCommands.id, input.commandId), eq(agentCommands.machineId, input.machineId)),
      )
      .get()
    if (command?.status !== 'failed') return false
    const now = Date.now()
    const remaining = command.expiresAt - now
    if (remaining <= 0) return false
    const delayMs = Math.max(0, Math.min(input.delayMs, remaining - 1))
    const nextAttemptAt = now + delayMs
    const updated = this.db
      .update(agentCommands)
      .set({
        status: 'pending',
        sentAt: nextAttemptAt,
        result: null,
        error: null,
        completedAt: null,
      })
      .where(
        and(
          eq(agentCommands.id, input.commandId),
          eq(agentCommands.machineId, input.machineId),
          eq(agentCommands.status, 'failed'),
        ),
      )
      .run()
    if (changesOf(updated) === 0) return false
    this.scheduleRetryDispatch(nextAttemptAt)
    return true
  }

  /** Prevents a pending/sent command from being delivered for a terminal job. */
  cancelForJob(machineId: string, commandId: string, reason: string): void {
    this.db
      .update(agentCommands)
      .set({ status: 'cancelled', error: reason, completedAt: Date.now() })
      .where(
        and(
          eq(agentCommands.id, commandId),
          eq(agentCommands.machineId, machineId),
          inArray(agentCommands.status, ['pending', 'sent']),
        ),
      )
      .run()
  }

  private scheduleRetryDispatch(at: number): void {
    const delay = Math.max(0, at - Date.now())
    const timer = setTimeout(() => {
      this.retryTimers.delete(timer)
      void this.dispatch()
    }, delay)
    timer.unref?.()
    this.retryTimers.add(timer)
  }

  private finish(
    commandId: string,
    ok: boolean,
    result: Record<string, unknown> | null,
    error: string | null,
  ): void {
    const now = Date.now()
    const command = this.db
      .select()
      .from(agentCommands)
      .where(eq(agentCommands.id, commandId))
      .get()
    if (!command || !['pending', 'sent'].includes(command.status)) return
    this.db
      .update(agentCommands)
      .set({
        status: ok ? 'completed' : 'failed',
        result,
        error,
        completedAt: now,
      })
      .where(eq(agentCommands.id, commandId))
      .run()
    if (command.jobId) {
      const job = this.db
        .select()
        .from(provisioningJobs)
        .where(eq(provisioningJobs.id, command.jobId))
        .get()
      if (job) {
        const steps = (Array.isArray(job.steps) ? job.steps : []) as Step[]
        for (const step of steps) {
          if (step.key === 'queued' || step.key === 'dispatch' || step.key === 'complete') {
            step.status = ok ? 'completed' : step.key === 'complete' ? 'failed' : 'completed'
            step.at = step.at ?? now
            if (step.key === 'complete' && !ok) step.detail = error
          }
        }
        this.db
          .update(provisioningJobs)
          .set({
            status: ok ? 'completed' : 'failed',
            steps,
            error: ok ? null : error,
            output: ok ? JSON.stringify(result ?? {}) : null,
            finishedAt: now,
            updatedAt: now,
          })
          .where(eq(provisioningJobs.id, job.id))
          .run()
        this.db
          .update(maintenanceSuppressions)
          .set({ releasedAt: now })
          .where(
            and(
              eq(maintenanceSuppressions.jobId, job.id),
              isNull(maintenanceSuppressions.releasedAt),
            ),
          )
          .run()
        this.bus.emit('provisioning.changed', { jobId: job.id })
        this.bus.emit('machine.changed', { machineId: command.machineId })
      }
    }
    this.logger.info('agent_command.finished', { commandId, ok, error })
    const completion: AgentCommandCompletion = {
      machineId: command.machineId,
      requestId: command.id,
      kind: command.kind,
      payload: (command.payload ?? {}) as Record<string, unknown>,
      ok,
      result,
      error,
    }
    const waiter = this.waiters.get(commandId)
    if (waiter) {
      clearTimeout(waiter.timer)
      this.waiters.delete(commandId)
      waiter.resolve(completion)
    }
    const listeners = [
      ...(this.completionListener ? [this.completionListener] : []),
      ...this.completionListeners,
    ]
    for (const listener of listeners) {
      try {
        listener(completion)
      } catch (listenerError) {
        this.logger.error('agent_command.completion_listener_failed', {
          commandId,
          error: listenerError instanceof Error ? listenerError.message : String(listenerError),
        })
      }
    }
  }
}
