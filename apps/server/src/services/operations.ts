import { randomUUID } from 'node:crypto'
import type { AppDatabase } from '@monitoring/database'
import {
  machineActionAllowlist,
  machines,
  maintenanceSuppressions,
  provisioningJobs,
  sshHostKeys,
  wolTargets,
} from '@monitoring/database'
import type {
  MachineActionDTO,
  MachineAuthorizationDTO,
  MachineManagementDTO,
  ProvisioningJobDTO,
  WolTargetDTO,
} from '@monitoring/protocol'
import {
  ACTION_MAP,
  ACTIONS,
  type ActionDefinition,
  parseActionParams,
} from '@monitoring/provisioning'
import { and, desc, eq, inArray } from 'drizzle-orm'
import type { AppConfig } from '../config.ts'
import { changesOf } from '../db-utils.ts'
import type { EventBus } from '../events.ts'
import type { Logger } from '../logger.ts'
import { evaluateManagementEnabled } from '../security/permissions.ts'
import type { AgentCommandService } from './agent-commands.ts'
import type { AuditService } from './audit.ts'
import { assertExternalExecutionAllowed } from './execution.ts'
import { OperationsError } from './operations/errors.ts'
import {
  ACTIVE_STATUSES,
  type AvailabilityContext,
  actionAvailability,
  type MachineRow,
  type ManagementInput,
  managementUpdate,
  operationDecision,
  parseManagementCapabilities,
  validateManagementInput,
} from './operations/policy.ts'
import {
  actionDto,
  authorizationDto,
  jobDto as jobView,
  managementDto,
  wolDto,
} from './operations/views.ts'
import { resolvePlatform } from './platform.ts'

export { OperationsError } from './operations/errors.ts'

export class OperationsService {
  constructor(
    private readonly db: AppDatabase,
    private readonly config: AppConfig,
    private readonly commands: AgentCommandService,
    private readonly audit: AuditService,
    private readonly bus: EventBus,
    private readonly logger: Logger,
  ) {}

  management(machine: MachineRow): MachineManagementDTO {
    return managementDto(machine, this.isHostKeyApproved(machine))
  }

  actionsFor(machine: MachineRow): MachineActionDTO[] {
    return ACTIONS.filter(
      (action) =>
        action.id !== 'agent.update' &&
        action.id !== 'agent.reinstall' &&
        action.id !== 'agent.rollback',
    ).map((action) => {
      let reason = actionAvailability(machine, action, this.availabilityContext(machine))
      if (action.id === 'wol.wake') {
        const target = this.db
          .select()
          .from(wolTargets)
          .where(eq(wolTargets.machineId, machine.id))
          .get()
        if (!target?.enabled) reason = 'Wake-on-LAN is not configured'
        else if (!target.relayMachineId) reason = 'A wake relay machine is required'
        else {
          const relay = this.requireMachine(target.relayMachineId)
          reason = actionAvailability(relay, action, this.availabilityContext(relay))
        }
      }
      return actionDto(action, reason)
    })
  }

  updateManagement(machineId: string, input: ManagementInput, actor: string): MachineManagementDTO {
    const permission = evaluateManagementEnabled(this.config)
    if (!permission.allowed) {
      throw new OperationsError('management_disabled', permission.message, 403)
    }
    const machine = this.requireMachine(machineId)
    const platform = resolvePlatform({
      platform: machine.platform,
      os: machine.os,
      capabilities: machine.capabilities,
    })
    if (platform !== 'linux') {
      const hasSshFields =
        input.host !== undefined ||
        input.port !== undefined ||
        input.username !== undefined ||
        input.credentialRef !== undefined ||
        input.network !== undefined
      if (hasSshFields) {
        throw new OperationsError(
          'unsupported_platform',
          'SSH remote management is supported only for Linux machines',
          422,
        )
      }
      validateManagementInput(input)
      if (input.enabled === undefined) return this.management(machine)
      const now = Date.now()
      this.db
        .update(machines)
        .set({ managementEnabled: input.enabled, updatedAt: now })
        .where(eq(machines.id, machineId))
        .run()
      this.audit.log(
        { type: 'user', id: actor },
        'management.configure',
        { type: 'machine', id: machineId },
        { enabled: input.enabled, platform },
      )
      this.bus.emit('machine.changed', { machineId })
      return this.management(this.requireMachine(machineId))
    }
    validateManagementInput(input)
    const next = managementUpdate(machine, input, Date.now())
    this.db.update(machines).set(next).where(eq(machines.id, machineId)).run()
    this.audit.log(
      { type: 'user', id: actor },
      'management.configure',
      { type: 'machine', id: machineId },
      {
        enabled: next.managementEnabled,
        host: next.sshHost,
        port: next.sshPort,
        username: next.sshUsername,
      },
    )
    this.bus.emit('machine.changed', { machineId })
    return this.management(this.requireMachine(machineId))
  }

  setCapabilitiesFromOutput(machineId: string, stdout: string, actor: string): void {
    const capabilities = parseManagementCapabilities(stdout)
    this.db
      .update(machines)
      .set({
        managementCapabilities: capabilities,
        passwordlessSudo: capabilities.sudo,
        sshLastCheckedAt: Date.now(),
        sshLastSuccessAt: Date.now(),
        updatedAt: Date.now(),
      })
      .where(eq(machines.id, machineId))
      .run()
    this.audit.log(
      { type: 'user', id: actor },
      'management.capabilities',
      { type: 'machine', id: machineId },
      capabilities,
    )
    this.bus.emit('machine.changed', { machineId })
  }

  createOperation(input: {
    machineId: string
    actionId: string
    params: Record<string, unknown>
    actor: string
    idempotencyKey?: string | null
    deferredUntil?: number | null
    rolloutId?: string | null
    confirm?: string | null
  }): ProvisioningJobDTO {
    assertExternalExecutionAllowed(
      this.config,
      input.actionId === 'wol.wake' ? 'wake-on-lan' : 'machine-operation',
    )
    const machine = this.requireMachine(input.machineId)
    const action = ACTION_MAP.get(input.actionId)
    if (!action) throw new OperationsError('unknown_action', 'Unknown action', 404)
    if (
      action.id === 'agent.update' ||
      action.id === 'agent.reinstall' ||
      action.id === 'agent.rollback'
    ) {
      throw new OperationsError(
        'use_update_endpoint',
        'Use the agent update endpoint so release compatibility is validated',
      )
    }
    if (action.confirmation === 'typed' && input.confirm !== action.id) {
      throw new OperationsError(
        'confirmation_required',
        `Type ${action.id} to confirm this operation`,
        422,
      )
    }
    if (action.confirmation === 'confirm' && input.confirm !== 'confirm') {
      throw new OperationsError('confirmation_required', 'Confirm this operation', 422)
    }
    const parsed = parseActionParams(action, input.params)
    let actionTarget = machine
    if (action.id === 'wol.wake') {
      const target = this.db
        .select()
        .from(wolTargets)
        .where(eq(wolTargets.machineId, machine.id))
        .get()
      if (!target?.enabled) {
        throw new OperationsError(
          'wol_not_configured',
          'Wake-on-LAN is not enabled for this machine',
          422,
        )
      }
      if (!target.relayMachineId) {
        throw new OperationsError(
          'relay_required',
          'Wake-on-LAN requires an approved relay machine',
          422,
        )
      }
      actionTarget = this.requireMachine(target.relayMachineId)
    }
    const decision = operationDecision(actionTarget, action, this.availabilityContext(actionTarget))
    if (!decision.allowed) {
      const status = decision.status === 200 || decision.status === 401 ? 403 : decision.status
      throw new OperationsError(decision.code, decision.message, status)
    }
    if (input.deferredUntil && input.deferredUntil > Date.now() && action.executor === 'agent') {
      throw new OperationsError(
        'deferred_not_supported',
        'Deferred scheduling is only supported for SSH operations',
        422,
      )
    }
    if (input.idempotencyKey) {
      const existing = this.db
        .select()
        .from(provisioningJobs)
        .where(eq(provisioningJobs.idempotencyKey, input.idempotencyKey))
        .get()
      if (existing) return this.jobDto(existing)
    }
    const { target, backupUnit } = this.resolveTarget(machine, action, parsed)
    const now = Date.now()
    const jobId = randomUUID()
    const ssh = action.executor === 'ssh' ? this.sshTarget(actionTarget) : null
    const steps = [
      { key: 'queued', label: 'Queued', status: 'pending', detail: null, at: null },
      ...(action.executor === 'agent'
        ? [
            {
              key: 'dispatch',
              label: 'Dispatch to agent',
              status: 'pending',
              detail: null,
              at: null,
            },
            {
              key: 'complete',
              label: 'Verify completion',
              status: 'pending',
              detail: null,
              at: null,
            },
          ]
        : []),
      ...(action.buildSteps
        ? action.buildSteps(parsed, { target, backupUnit }).map((step) => ({
            key: step.key,
            label: step.label,
            status: 'pending',
            detail: null,
            at: null,
          }))
        : []),
    ]
    this.db.transaction((tx) => {
      const active = tx
        .select({ id: provisioningJobs.id })
        .from(provisioningJobs)
        .where(
          and(
            eq(provisioningJobs.machineId, machine.id),
            inArray(provisioningJobs.status, [...ACTIVE_STATUSES]),
          ),
        )
        .get()
      if (active)
        throw new OperationsError(
          'operation_active',
          'This machine already has an active operation',
          409,
        )
      tx.insert(provisioningJobs)
        .values({
          id: jobId,
          machineId: machine.id,
          type: 'operation',
          action: action.id,
          params: { ...parsed, _target: target, _backupUnit: backupUnit ?? null },
          status: 'queued',
          steps,
          host: ssh?.host ?? null,
          port: ssh?.port ?? null,
          username: ssh?.username ?? null,
          credentialRef: ssh?.credentialRef ?? null,
          hostKeyFingerprint: ssh?.fingerprint ?? null,
          requestedBy: input.actor,
          idempotencyKey: input.idempotencyKey ?? null,
          deferredUntil: input.deferredUntil ?? null,
          rolloutId: input.rolloutId ?? null,
          createdAt: now,
          updatedAt: now,
        })
        .run()
      if (action.risk === 'disruptive' || action.risk === 'high') {
        tx.insert(maintenanceSuppressions)
          .values({
            id: randomUUID(),
            machineId: machine.id,
            jobId,
            reason: `operation:${action.id}`,
            until: now + action.timeoutMs + 120_000,
            createdAt: now,
          })
          .run()
      }
    })
    if (action.executor === 'agent') {
      this.commands.enqueue({
        machineId: machine.id,
        kind: action.command as never,
        jobId,
        expiresAt: now + 45_000,
      })
    }
    this.audit.log(
      { type: 'user', id: input.actor },
      'operation.create',
      { type: 'machine', id: machine.id },
      {
        jobId,
        action: action.id,
        risk: action.risk,
        target,
        deferredUntil: input.deferredUntil ?? null,
      },
    )
    this.logger.info('operation.created', { jobId, machineId: machine.id, action: action.id })
    this.bus.emit('provisioning.changed', { jobId })
    return this.jobDto(this.requireJob(jobId))
  }

  listJobs(machineId?: string, limit = 100): ProvisioningJobDTO[] {
    const rows = machineId
      ? this.db
          .select()
          .from(provisioningJobs)
          .where(eq(provisioningJobs.machineId, machineId))
          .orderBy(desc(provisioningJobs.createdAt))
          .limit(Math.min(limit, 200))
          .all()
      : this.db
          .select()
          .from(provisioningJobs)
          .orderBy(desc(provisioningJobs.createdAt))
          .limit(Math.min(limit, 200))
          .all()
    return rows.map((row) => this.jobDto(row))
  }

  activeOperation(machineId: string): string | null {
    const row = this.db
      .select({
        id: provisioningJobs.id,
        action: provisioningJobs.action,
        type: provisioningJobs.type,
      })
      .from(provisioningJobs)
      .where(
        and(
          eq(provisioningJobs.machineId, machineId),
          inArray(provisioningJobs.status, [...ACTIVE_STATUSES]),
        ),
      )
      .orderBy(desc(provisioningJobs.createdAt))
      .get()
    return row ? (row.action ?? row.type) : null
  }

  authorizations(machineId: string): MachineAuthorizationDTO[] {
    return this.db
      .select()
      .from(machineActionAllowlist)
      .where(eq(machineActionAllowlist.machineId, machineId))
      .orderBy(machineActionAllowlist.kind, machineActionAllowlist.target)
      .all()
      .map(authorizationDto)
  }

  addAuthorization(input: {
    machineId: string
    kind: 'service' | 'container' | 'backup'
    target: string
    config?: Record<string, unknown>
    actor: string
  }): MachineAuthorizationDTO {
    this.requireMachine(input.machineId)
    if (!['service', 'container', 'backup'].includes(input.kind)) {
      throw new OperationsError('invalid_kind', 'Invalid authorization kind')
    }
    if (!/^[A-Za-z0-9_.:@/-]{1,200}$/.test(input.target)) {
      throw new OperationsError('invalid_target', 'Invalid authorization target')
    }
    if (input.kind === 'backup' && !/^[A-Za-z0-9_.@:-]+\.(service|timer)$/.test(input.target)) {
      throw new OperationsError(
        'invalid_backup_unit',
        'Backups must reference an allowlisted systemd unit',
      )
    }
    const now = Date.now()
    const existing = this.db
      .select()
      .from(machineActionAllowlist)
      .where(
        and(
          eq(machineActionAllowlist.machineId, input.machineId),
          eq(machineActionAllowlist.kind, input.kind),
          eq(machineActionAllowlist.target, input.target),
        ),
      )
      .get()
    if (existing) {
      this.db
        .update(machineActionAllowlist)
        .set({ enabled: true, config: input.config ?? {}, updatedAt: now })
        .where(eq(machineActionAllowlist.id, existing.id))
        .run()
    } else {
      this.db
        .insert(machineActionAllowlist)
        .values({
          id: randomUUID(),
          machineId: input.machineId,
          kind: input.kind,
          target: input.target,
          enabled: true,
          config: input.config ?? {},
          createdBy: input.actor,
          createdAt: now,
          updatedAt: now,
        })
        .run()
    }
    this.audit.log(
      { type: 'user', id: input.actor },
      'authorization.create',
      { type: 'machine', id: input.machineId },
      { kind: input.kind, target: input.target },
    )
    this.bus.emit('machine.changed', { machineId: input.machineId })
    return this.authorizations(input.machineId).find(
      (item) => item.kind === input.kind && item.target === input.target,
    ) as MachineAuthorizationDTO
  }

  removeAuthorization(machineId: string, authorizationId: string, actor: string): void {
    const result = this.db
      .delete(machineActionAllowlist)
      .where(
        and(
          eq(machineActionAllowlist.id, authorizationId),
          eq(machineActionAllowlist.machineId, machineId),
        ),
      )
      .run()
    if (changesOf(result) === 0)
      throw new OperationsError('not_found', 'Authorization not found', 404)
    this.audit.log(
      { type: 'user', id: actor },
      'authorization.remove',
      { type: 'machine', id: machineId },
      { authorizationId },
    )
    this.bus.emit('machine.changed', { machineId })
  }

  wol(machineId: string): WolTargetDTO | null {
    const row = this.db.select().from(wolTargets).where(eq(wolTargets.machineId, machineId)).get()
    return row ? wolDto(row) : null
  }

  saveWol(
    machineId: string,
    input: Omit<WolTargetDTO, 'machineId' | 'updatedAt'>,
    actor: string,
  ): WolTargetDTO {
    this.requireMachine(machineId)
    if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(input.macAddress)) {
      throw new OperationsError('invalid_mac', 'Invalid MAC address')
    }
    if (!/^[0-9a-f.:]+$/i.test(input.broadcastAddress)) {
      throw new OperationsError('invalid_broadcast', 'Invalid broadcast address')
    }
    if (input.relayMachineId && input.relayMachineId !== machineId) {
      const relay = this.requireMachine(input.relayMachineId)
      const reason = actionAvailability(
        relay,
        ACTION_MAP.get('management.test') as ActionDefinition,
        this.availabilityContext(relay),
      )
      if (reason)
        throw new OperationsError('relay_unavailable', `Wake relay unavailable: ${reason}`, 422)
    }
    const now = Date.now()
    this.db
      .insert(wolTargets)
      .values({
        machineId,
        macAddress: input.macAddress.toLowerCase(),
        broadcastAddress: input.broadcastAddress,
        network: input.network,
        relayMachineId: input.relayMachineId,
        verifyTimeoutSeconds: Math.max(30, Math.min(input.verifyTimeoutSeconds, 900)),
        enabled: input.enabled,
        createdBy: actor,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: wolTargets.machineId,
        set: {
          macAddress: input.macAddress.toLowerCase(),
          broadcastAddress: input.broadcastAddress,
          network: input.network,
          relayMachineId: input.relayMachineId,
          verifyTimeoutSeconds: Math.max(30, Math.min(input.verifyTimeoutSeconds, 900)),
          enabled: input.enabled,
          updatedAt: now,
        },
      })
      .run()
    this.audit.log(
      { type: 'user', id: actor },
      'wol.configure',
      { type: 'machine', id: machineId },
      { network: input.network, enabled: input.enabled, relayMachineId: input.relayMachineId },
    )
    this.bus.emit('machine.changed', { machineId })
    return this.wol(machineId) as WolTargetDTO
  }

  removeWol(machineId: string, actor: string): void {
    const result = this.db.delete(wolTargets).where(eq(wolTargets.machineId, machineId)).run()
    if (changesOf(result) === 0)
      throw new OperationsError('not_found', 'Wake target not found', 404)
    this.audit.log({ type: 'user', id: actor }, 'wol.remove', { type: 'machine', id: machineId })
    this.bus.emit('machine.changed', { machineId })
  }

  private availabilityContext(machine: MachineRow): AvailabilityContext {
    return {
      managementEnabled: this.config.managementEnabled,
      provisioningEnabled: this.config.provisioningEnabled,
      provisioningHostsAllowed:
        this.config.provisioningAllowedHosts.length > 0 ||
        this.config.provisioningTailscaleDiscovery,
      hostKeyApproved: this.isHostKeyApproved(machine),
      authorized: (kind) => this.isAuthorized(machine.id, kind),
    }
  }

  private resolveTarget(
    machine: MachineRow,
    action: ActionDefinition,
    params: Record<string, unknown>,
  ): { target: string; backupUnit?: string } {
    if (action.id.startsWith('service.')) {
      const target = String(params.name ?? '')
      const row = this.db
        .select({ id: machineActionAllowlist.id })
        .from(machineActionAllowlist)
        .where(
          and(
            eq(machineActionAllowlist.machineId, machine.id),
            eq(machineActionAllowlist.kind, 'service'),
            eq(machineActionAllowlist.target, target),
            eq(machineActionAllowlist.enabled, true),
          ),
        )
        .get()
      if (!row) {
        throw new OperationsError(
          'target_not_authorized',
          'Service is not explicitly authorized',
          403,
        )
      }
      return { target }
    }
    if (action.id === 'backup.run') {
      const backupId = String(params.backupId ?? '')
      const row = this.db
        .select()
        .from(machineActionAllowlist)
        .where(
          and(
            eq(machineActionAllowlist.id, backupId),
            eq(machineActionAllowlist.machineId, machine.id),
            eq(machineActionAllowlist.kind, 'backup'),
            eq(machineActionAllowlist.enabled, true),
          ),
        )
        .get()
      if (!row) {
        throw new OperationsError(
          'target_not_authorized',
          'Backup action is not explicitly authorized',
          403,
        )
      }
      return { target: row.target, backupUnit: row.target }
    }
    if (action.id.startsWith('container.')) {
      const target = String(params.containerId ?? '')
      if (!this.isAuthorized(machine.id, 'container', target)) {
        throw new OperationsError(
          'target_not_authorized',
          'Container is not explicitly authorized',
          403,
        )
      }
      return { target }
    }
    return { target: action.id }
  }

  private isAuthorized(machineId: string, kind: string, target?: string): boolean {
    return Boolean(
      this.db
        .select({ id: machineActionAllowlist.id })
        .from(machineActionAllowlist)
        .where(
          target
            ? and(
                eq(machineActionAllowlist.machineId, machineId),
                eq(machineActionAllowlist.kind, kind),
                eq(machineActionAllowlist.target, target),
                eq(machineActionAllowlist.enabled, true),
              )
            : and(
                eq(machineActionAllowlist.machineId, machineId),
                eq(machineActionAllowlist.kind, kind),
                eq(machineActionAllowlist.enabled, true),
              ),
        )
        .get(),
    )
  }

  private isHostKeyApproved(machine: MachineRow): boolean {
    if (!machine.sshHost || !machine.sshPort || !machine.sshHostKeyFingerprint) return false
    return Boolean(
      this.db
        .select({ fingerprint: sshHostKeys.fingerprint })
        .from(sshHostKeys)
        .where(
          and(
            eq(sshHostKeys.host, machine.sshHost),
            eq(sshHostKeys.port, machine.sshPort),
            eq(sshHostKeys.fingerprint, machine.sshHostKeyFingerprint),
            eq(sshHostKeys.status, 'approved'),
          ),
        )
        .get(),
    )
  }

  private sshTarget(machine: MachineRow) {
    return {
      host: machine.sshHost as string,
      port: machine.sshPort as number,
      username: machine.sshUsername as string,
      credentialRef: machine.sshCredentialRef as string,
      fingerprint: machine.sshHostKeyFingerprint as string,
    }
  }

  private requireMachine(id: string): MachineRow {
    const row = this.db.select().from(machines).where(eq(machines.id, id)).get()
    if (!row) throw new OperationsError('machine_not_found', 'Machine not found', 404)
    return row
  }

  private requireJob(id: string) {
    const row = this.db.select().from(provisioningJobs).where(eq(provisioningJobs.id, id)).get()
    if (!row) throw new OperationsError('job_not_found', 'Job not found', 404)
    return row
  }

  private jobDto(row: typeof provisioningJobs.$inferSelect): ProvisioningJobDTO {
    const machine = row.machineId
      ? this.db
          .select({ displayName: machines.displayName })
          .from(machines)
          .where(eq(machines.id, row.machineId))
          .get()
      : null
    return jobView(row, machine?.displayName ?? null)
  }
}
