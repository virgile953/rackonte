import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { EnrollmentError, type EnrollmentInput } from '../apps/server/src/services/enrollment.ts'
import { machineCredentials, machines, telemetrySnapshots } from '../packages/database/src/index.ts'
import { createTestContext, type TestContext } from './helpers.ts'

function enrollmentInput(overrides: Partial<EnrollmentInput> = {}): EnrollmentInput {
  return {
    token: '',
    machineId: crypto.randomUUID(),
    hostname: 'identity-host',
    arch: 'x86_64',
    os: 'Ubuntu',
    osVersion: '24.04',
    kernel: '6.8.0',
    agentVersion: '0.6.0',
    protocolVersion: 1,
    ...overrides,
  }
}

describe('machine identity lifecycle', () => {
  let context: TestContext

  beforeEach(() => {
    context = createTestContext()
  })

  afterEach(() => {
    context.close()
  })

  test('enrollment tokens are clamped, single-use, hashed and never listed raw', () => {
    const short = context.services.enrollment.createToken({
      label: 'short',
      ttlSeconds: 1,
      autoApprove: false,
      createdBy: null,
    })
    const long = context.services.enrollment.createToken({
      label: 'long',
      ttlSeconds: 999_999,
      autoApprove: false,
      createdBy: null,
    })
    const now = Date.now()
    expect(short.token).toStartWith('enr_')
    expect(short.expiresAt - now).toBeLessThanOrEqual(61_000)
    expect(long.expiresAt - now).toBeLessThanOrEqual(86_401_000)
    const listed = context.services.enrollment.listTokens()
    expect(JSON.stringify(listed)).not.toContain(short.token)
    expect(JSON.stringify(listed)).not.toContain(long.token)
    expect(JSON.stringify(context.services.enrollment.listTokens())).not.toContain('tokenHash')

    const input = enrollmentInput({
      token: short.token,
      machineId: '00000000-0000-4000-8000-000000000001',
    })
    const first = context.services.enrollment.enroll(input)
    expect(first.credential).toStartWith('mch_')
    expect(() => context.services.enrollment.enroll(input)).toThrow(EnrollmentError)
  })

  test('manual tokens create pending machines and approval enables monitoring', () => {
    const token = context.services.enrollment.createToken({
      label: 'approval',
      ttlSeconds: 600,
      autoApprove: false,
      createdBy: null,
    })
    const machineId = crypto.randomUUID()
    const result = context.services.enrollment.enroll(
      enrollmentInput({ token: token.token, machineId }),
    )
    expect(result.machineId).toBe(machineId)
    const row = context.runtime.db.select().from(machines).where(eq(machines.id, machineId)).get()
    expect(row?.status).toBe('pending')
    expect(row?.monitoringEnabled).toBe(false)
    context.services.machines.approve(machineId)
    const approved = context.runtime.db
      .select()
      .from(machines)
      .where(eq(machines.id, machineId))
      .get()
    expect(approved?.status).toBe('offline')
    expect(approved?.monitoringEnabled).toBe(true)
    // Approval is idempotent.
    context.services.machines.approve(machineId)
    expect(
      context.runtime.db.select().from(machines).where(eq(machines.id, machineId)).get()
        ?.monitoringEnabled,
    ).toBe(true)
  })

  test('recovery preserves identity and history while rotating credentials', () => {
    const firstToken = context.services.enrollment.createToken({
      label: 'initial',
      ttlSeconds: 600,
      autoApprove: true,
      createdBy: null,
    })
    const machineId = crypto.randomUUID()
    const first = context.services.enrollment.enroll(
      enrollmentInput({ token: firstToken.token, machineId, hostname: 'before' }),
    )
    expect(context.services.enrollment.authenticate(first.credential)?.machineId).toBe(machineId)

    context.services.machines.update(machineId, { displayName: 'Preserved name' })
    context.runtime.sqlite
      .prepare(
        `INSERT INTO telemetry_snapshots
          (machine_id, session_id, boot_id, sequence, observed_at, cpu_pct, cpu_user_pct,
           cpu_system_pct, cpu_iowait_pct, cpu_steal_pct, memory_total_bytes, memory_used_bytes,
           memory_available_bytes, swap_total_bytes, swap_used_bytes, uptime_seconds)
         VALUES (?, 'sess-1', 'boot-1', 1, ?, 1, 1, 0, 0, 0, 100, 50, 50, 0, 0, 10)`,
      )
      .run(machineId, Date.now())
    expect(
      context.runtime.db
        .select()
        .from(telemetrySnapshots)
        .where(eq(telemetrySnapshots.machineId, machineId))
        .all().length,
    ).toBe(1)

    const revokedEvents: string[] = []
    context.services.bus.on('agent.credential.revoked', ({ machineId: id }) =>
      revokedEvents.push(id),
    )
    const recovery = context.services.enrollment.createToken({
      label: 'recovery',
      ttlSeconds: 600,
      autoApprove: true,
      machineId,
      kind: 'recover',
      createdBy: null,
    })
    const rotated = context.services.enrollment.enroll(
      enrollmentInput({ token: recovery.token, machineId, hostname: 'after', arch: 'aarch64' }),
    )
    expect(rotated.machineId).toBe(machineId)
    expect(rotated.credential).not.toBe(first.credential)
    expect(context.services.enrollment.authenticate(first.credential)).toBeNull()
    expect(context.services.enrollment.authenticate(rotated.credential)?.machineId).toBe(machineId)
    expect(revokedEvents).toEqual([machineId])

    const row = context.runtime.db.select().from(machines).where(eq(machines.id, machineId)).get()
    expect(row?.displayName).toBe('Preserved name')
    expect(row?.hostname).toBe('after')
    expect(row?.architecture).toBe('aarch64')
    expect(
      context.runtime.db
        .select()
        .from(telemetrySnapshots)
        .where(eq(telemetrySnapshots.machineId, machineId))
        .all().length,
    ).toBe(1)

    const credentials = context.services.enrollment.listMachineCredentials(machineId)
    expect(credentials.length).toBe(2)
    expect(credentials.filter((entry) => !entry.revokedAt).length).toBe(1)
    const serialized = JSON.stringify(credentials)
    expect(serialized).not.toContain(first.credential)
    expect(serialized).not.toContain(rotated.credential)
    expect(serialized).not.toContain('tokenHash')
    for (const entry of credentials) expect(entry.prefix.length).toBeLessThan(16)
    const stored = context.runtime.db
      .select()
      .from(machineCredentials)
      .where(eq(machineCredentials.machineId, machineId))
      .all()
    expect(stored.every((entry) => !entry.tokenHash.startsWith('mch_'))).toBe(true)
  })

  test('recovery tokens must be bound and duplicate identities are rejected', () => {
    expect(() =>
      context.services.enrollment.createToken({
        label: 'bad',
        ttlSeconds: 600,
        autoApprove: true,
        kind: 'recover',
        createdBy: null,
      }),
    ).toThrow(EnrollmentError)

    const firstToken = context.services.enrollment.createToken({
      label: 'initial',
      ttlSeconds: 600,
      autoApprove: true,
      createdBy: null,
    })
    const machineId = crypto.randomUUID()
    const initial = context.services.enrollment.enroll(
      enrollmentInput({ token: firstToken.token, machineId }),
    )
    const recoveryToken = context.services.enrollment.createToken({
      label: 'recover',
      ttlSeconds: 600,
      autoApprove: true,
      kind: 'recover',
      machineId,
      createdBy: null,
    })
    expect(() =>
      context.services.enrollment.enroll(
        enrollmentInput({ token: recoveryToken.token, machineId: crypto.randomUUID() }),
      ),
    ).toThrow(/different machine identity/)
    const recovered = context.services.enrollment.enroll(
      enrollmentInput({ token: recoveryToken.token, machineId: '' }),
    )
    expect(recovered.machineId).toBe(machineId)
    expect(recovered.credential).not.toBe(initial.credential)
    expect(context.services.enrollment.authenticate(initial.credential)).toBeNull()
    expect(context.services.enrollment.authenticate(recovered.credential)?.machineId).toBe(
      machineId,
    )

    const secondToken = context.services.enrollment.createToken({
      label: 'duplicate',
      ttlSeconds: 600,
      autoApprove: true,
      createdBy: null,
    })
    expect(() =>
      context.services.enrollment.enroll(
        enrollmentInput({ token: secondToken.token, machineId, hostname: 'dup' }),
      ),
    ).toThrow(EnrollmentError)
    // Failed attempt must not consume the token or mint a credential.
    const retry = context.services.enrollment.enroll(
      enrollmentInput({ token: secondToken.token, machineId: crypto.randomUUID() }),
    )
    expect(retry.credential).toStartWith('mch_')
  })

  test('credential revocation and machine removal invalidate access and emit events', () => {
    const token = context.services.enrollment.createToken({
      label: 'revoke',
      ttlSeconds: 600,
      autoApprove: true,
      createdBy: null,
    })
    const machineId = crypto.randomUUID()
    const enrolled = context.services.enrollment.enroll(
      enrollmentInput({ token: token.token, machineId }),
    )
    const events: string[] = []
    context.services.bus.on('agent.credential.revoked', ({ machineId: id }) =>
      events.push(`revoked:${id}`),
    )
    context.services.bus.on('machine.removed', ({ machineId: id }) => events.push(`removed:${id}`))
    expect(context.services.enrollment.revokeMachineCredentials(machineId)).toBe(1)
    expect(context.services.enrollment.authenticate(enrolled.credential)).toBeNull()
    context.services.machines.remove(machineId)
    expect(events).toEqual([`revoked:${machineId}`, `removed:${machineId}`])
    expect(
      context.runtime.db.select().from(machines).where(eq(machines.id, machineId)).get(),
    ).toBeUndefined()
  })
})
