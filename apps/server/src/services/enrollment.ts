import { randomUUID } from 'node:crypto'
import type { AppDatabase } from '@monitoring/database'
import { enrollmentTokens, machineCredentials, machines } from '@monitoring/database'
import type { CollectorConfig } from '@monitoring/protocol'
import {
  DEFAULT_AVAILABILITY,
  DEFAULT_COLLECTION_INTERVALS,
  PROTOCOL_VERSION,
} from '@monitoring/shared'
import { hashToken, randomToken, tokenPrefix } from '@monitoring/shared/crypto.ts'
import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import type { AppConfig } from '../config.ts'
import { changesOf } from '../db-utils.ts'
import type { EventBus } from '../events.ts'
import type { Logger } from '../logger.ts'
import { assertExternalExecutionAllowed } from './execution.ts'
import { normalizeMachineArchitecture, platformFromEnrollment } from './platform.ts'

export interface EnrollmentInput {
  token: string
  machineId: string
  hostname: string
  arch: string
  os: string
  osVersion: string
  kernel: string
  agentVersion: string
  protocolVersion: number
  platform?: string | null
}

export interface EnrollmentResult {
  machineId: string
  credential: string
  protocolVersion: number
  config: CollectorConfig
  serverTime: number
}

export class EnrollmentError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 401 | 403 | 409 | 410 = 400,
  ) {
    super(message)
    this.name = 'EnrollmentError'
  }
}

export class EnrollmentService {
  constructor(
    private readonly db: AppDatabase,
    private readonly config: AppConfig,
    private readonly bus: EventBus,
    private readonly logger: Logger,
  ) {}

  createToken(input: {
    label: string
    ttlSeconds: number
    autoApprove: boolean
    machineId?: string | null
    kind?: 'enroll' | 'recover'
    createdBy: string | null
  }) {
    const ttl = Math.min(Math.max(input.ttlSeconds, 60), 86_400)
    if (input.kind === 'recover' && !input.machineId) {
      throw new EnrollmentError(
        'machine_required',
        'Recovery tokens must be bound to a machine',
        400,
      )
    }
    if (input.machineId) {
      const machine = this.db.select().from(machines).where(eq(machines.id, input.machineId)).get()
      if (!machine)
        throw new EnrollmentError('machine_not_found', 'Machine not found', 404 as never)
    }
    const token = randomToken('enr', 32)
    const now = Date.now()
    const expiresAt = now + ttl * 1000
    const row = this.db
      .insert(enrollmentTokens)
      .values({
        id: randomUUID(),
        tokenHash: hashToken(token, this.config.machineTokenPepper),
        prefix: tokenPrefix(token),
        label: input.label,
        expiresAt,
        machineId: input.machineId ?? null,
        kind: input.kind ?? 'enroll',
        autoApprove: input.autoApprove,
        createdBy: input.createdBy,
        createdAt: now,
      })
      .returning()
      .get()
    this.logger.info('enrollment.token.created', {
      tokenId: row.id,
      label: input.label,
      expiresAt,
      kind: row.kind,
    })
    return {
      id: row.id,
      token,
      label: row.label,
      prefix: row.prefix,
      expiresAt,
      autoApprove: row.autoApprove,
      machineId: row.machineId,
      kind: row.kind,
      createdAt: now,
    }
  }

  listTokens() {
    return this.db
      .select({
        id: enrollmentTokens.id,
        label: enrollmentTokens.label,
        prefix: enrollmentTokens.prefix,
        expiresAt: enrollmentTokens.expiresAt,
        usedAt: enrollmentTokens.usedAt,
        usedByMachineId: enrollmentTokens.usedByMachineId,
        machineId: enrollmentTokens.machineId,
        kind: enrollmentTokens.kind,
        autoApprove: enrollmentTokens.autoApprove,
        createdAt: enrollmentTokens.createdAt,
      })
      .from(enrollmentTokens)
      .orderBy(desc(enrollmentTokens.createdAt))
      .limit(100)
      .all()
  }

  revokeToken(id: string): void {
    this.db.delete(enrollmentTokens).where(eq(enrollmentTokens.id, id)).run()
  }

  enroll(input: EnrollmentInput): EnrollmentResult {
    assertExternalExecutionAllowed(this.config, 'enrollment')
    return this.enrollWithPolicy(input)
  }

  /**
   * Seeds an explicitly simulated machine. Only the simulator script calls
   * this; the public enrollment route never does. The resulting machine still
   * has no real infrastructure behind it and is marked simulated by the caller.
   */
  enrollSimulated(input: EnrollmentInput): EnrollmentResult {
    if (!this.config.simulatorEnabled) {
      throw new EnrollmentError('simulation_disabled', 'The simulator is not enabled', 403)
    }
    return this.enrollWithPolicy(input)
  }

  private enrollWithPolicy(input: EnrollmentInput): EnrollmentResult {
    if (input.protocolVersion !== PROTOCOL_VERSION) {
      throw new EnrollmentError(
        'protocol_mismatch',
        `Protocol ${input.protocolVersion} is not supported (server ${PROTOCOL_VERSION})`,
        409,
      )
    }
    const tokenHash = hashToken(input.token, this.config.machineTokenPepper)
    const outcome = this.db.transaction((tx) => {
      const token = tx
        .select()
        .from(enrollmentTokens)
        .where(and(eq(enrollmentTokens.tokenHash, tokenHash), isNull(enrollmentTokens.usedAt)))
        .get()
      if (!token) {
        throw new EnrollmentError(
          'invalid_token',
          'Enrollment token is invalid or already used',
          401,
        )
      }
      const now = Date.now()
      if (token.expiresAt <= now) {
        throw new EnrollmentError('expired_token', 'Enrollment token has expired', 410)
      }

      const requestedMachineId = input.machineId?.trim() ?? ''
      if (token.machineId && requestedMachineId && requestedMachineId !== token.machineId) {
        throw new EnrollmentError(
          'identity_mismatch',
          'Recovery token is bound to a different machine identity',
          409,
        )
      }
      const targetId = token.machineId ?? (requestedMachineId || randomUUID())
      const existing = tx.select().from(machines).where(eq(machines.id, targetId)).get()
      if (existing && token.machineId !== targetId) {
        throw new EnrollmentError(
          'duplicate_identity',
          'This machine identity already exists. Use a recovery token bound to the machine.',
          409,
        )
      }

      const platform = platformFromEnrollment({ platform: input.platform, os: input.os })
      const architecture =
        platform === 'windows'
          ? (normalizeMachineArchitecture(input.arch, platform) ?? input.arch)
          : input.arch
      if (!existing) {
        tx.insert(machines)
          .values({
            id: targetId,
            displayName: input.hostname,
            hostname: input.hostname,
            status: token.autoApprove || token.kind === 'recover' ? 'offline' : 'pending',
            category: 'other',
            availabilityPolicy: 'on-demand',
            tags: [],
            unreachableAfterSeconds: DEFAULT_AVAILABILITY.unreachableAfterSeconds,
            offlineAfterSeconds: DEFAULT_AVAILABILITY.offlineAfterSeconds,
            incidentGraceSeconds: DEFAULT_AVAILABILITY.incidentGraceSeconds,
            os: input.os,
            osVersion: input.osVersion,
            platform,
            kernel: input.kernel,
            architecture,
            agentVersion: input.agentVersion,
            protocolVersion: input.protocolVersion,
            monitoringEnabled: token.autoApprove,
            simulated: false,
            enrollmentMethod: token.kind === 'recover' ? 'recovery' : 'manual',
            createdAt: now,
            updatedAt: now,
          })
          .run()
      } else {
        tx.update(machines)
          .set({
            hostname: input.hostname,
            os: input.os,
            osVersion: input.osVersion,
            platform,
            kernel: input.kernel,
            architecture,
            agentVersion: input.agentVersion,
            protocolVersion: input.protocolVersion,
            updatedAt: now,
            ...(token.kind === 'recover' || token.autoApprove
              ? { monitoringEnabled: true, status: 'offline' }
              : {}),
          })
          .where(eq(machines.id, targetId))
          .run()
      }

      // A successful enrollment always rotates credentials for that identity.
      tx.update(machineCredentials)
        .set({ revokedAt: now })
        .where(
          and(eq(machineCredentials.machineId, targetId), isNull(machineCredentials.revokedAt)),
        )
        .run()

      const credential = randomToken('mch', 32)
      tx.insert(machineCredentials)
        .values({
          id: randomUUID(),
          machineId: targetId,
          tokenHash: hashToken(credential, this.config.machineTokenPepper),
          prefix: tokenPrefix(credential),
          createdAt: now,
        })
        .run()

      const used = tx
        .update(enrollmentTokens)
        .set({ usedAt: now, usedByMachineId: targetId })
        .where(and(eq(enrollmentTokens.id, token.id), isNull(enrollmentTokens.usedAt)))
        .returning({ id: enrollmentTokens.id })
        .get()
      if (!used)
        throw new EnrollmentError('invalid_token', 'Enrollment token was already used', 401)

      return {
        rotated: Boolean(existing),
        result: {
          machineId: targetId,
          credential,
          protocolVersion: PROTOCOL_VERSION,
          config: {
            intervals: { ...DEFAULT_COLLECTION_INTERVALS },
            enabledCollectors: [
              'cpu',
              'memory',
              'network',
              'diskio',
              'filesystem',
              'temperature',
              'systemd',
              'docker',
              'updates',
              'gpu',
              'tailscale',
              'hardware',
              'processes',
            ],
            monitoredServices: [],
            accountingInterfaces: [],
            dockerEnabled: false,
            updatesEnabled: true,
          },
          serverTime: now,
        },
      }
    })
    if (outcome.rotated) {
      this.bus.emit('agent.credential.revoked', { machineId: outcome.result.machineId })
    }
    this.bus.emit('machine.changed', { machineId: outcome.result.machineId })
    return outcome.result
  }

  authenticate(token: string): { machineId: string; credentialId: string } | null {
    if (!token.startsWith('mch_')) return null
    const hash = hashToken(token, this.config.machineTokenPepper)
    const row = this.db
      .select({
        credentialId: machineCredentials.id,
        machineId: machineCredentials.machineId,
        revokedAt: machineCredentials.revokedAt,
        lastUsedAt: machineCredentials.lastUsedAt,
      })
      .from(machineCredentials)
      .where(eq(machineCredentials.tokenHash, hash))
      .get()
    if (!row || row.revokedAt) return null
    if (!row.lastUsedAt || Date.now() - row.lastUsedAt > 60_000) {
      this.db
        .update(machineCredentials)
        .set({ lastUsedAt: Date.now() })
        .where(eq(machineCredentials.id, row.credentialId))
        .run()
    }
    return { machineId: row.machineId, credentialId: row.credentialId }
  }

  revokeMachineCredentials(machineId: string): number {
    const result = this.db
      .update(machineCredentials)
      .set({ revokedAt: Date.now() })
      .where(and(eq(machineCredentials.machineId, machineId), isNull(machineCredentials.revokedAt)))
      .run()
    this.bus.emit('agent.credential.revoked', { machineId })
    this.bus.emit('machine.changed', { machineId })
    return changesOf(result)
  }

  listMachineCredentials(machineId: string) {
    return this.db
      .select({
        id: machineCredentials.id,
        prefix: machineCredentials.prefix,
        createdAt: machineCredentials.createdAt,
        revokedAt: machineCredentials.revokedAt,
        lastUsedAt: machineCredentials.lastUsedAt,
      })
      .from(machineCredentials)
      .where(eq(machineCredentials.machineId, machineId))
      .orderBy(desc(machineCredentials.createdAt))
      .all()
  }

  pruneExpiredTokens(): number {
    const result = this.db
      .delete(enrollmentTokens)
      .where(sql`${enrollmentTokens.expiresAt} < ${Date.now() - 86_400_000}`)
      .run()
    return changesOf(result)
  }
}
