import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { createApp } from '../apps/server/src/app.ts'
import type { Auth } from '../apps/server/src/auth/config.ts'
import { machines, provisioningJobs, telemetrySnapshots } from '../packages/database/src/index.ts'
import { createTestContext, type TestContext } from './helpers.ts'

function adminAuth(): Auth {
  return {
    api: {
      getSession: async () => ({
        user: {
          id: 'user-admin',
          name: 'admin',
          email: 'admin@example.com',
          role: 'admin',
          twoFactorEnabled: true,
        },
        session: {
          id: 'session-admin',
          userId: 'user-admin',
          createdAt: new Date(),
          updatedAt: new Date(),
          expiresAt: new Date(Date.now() + 3_600_000),
          token: 'token',
        },
      }),
    },
    handler: async () => new Response(null, { status: 404 }),
  } as unknown as Auth
}

function enrollmentInput(machineId: string, overrides: Record<string, unknown> = {}) {
  return {
    token: '',
    machineId,
    hostname: 'delete-host',
    arch: 'x86_64',
    os: 'Ubuntu',
    osVersion: '24.04',
    kernel: '6.8.0',
    agentVersion: '0.7.0',
    protocolVersion: 1,
    ...overrides,
  }
}

describe('machine deletion', () => {
  let context: TestContext

  beforeEach(() => {
    context = createTestContext()
  })

  afterEach(() => {
    context.close()
  })

  function app() {
    return createApp({
      config: { ...context.services.config, dashboardPublic: true },
      services: context.services,
      auth: adminAuth(),
      logger: context.services.logger,
    })
  }

  test('local-only deletion removes every machine-scoped row and preserves other machines', async () => {
    const machineId = crypto.randomUUID()
    const otherId = crypto.randomUUID()
    const tokenA = context.services.enrollment.createToken({
      label: 'delete',
      ttlSeconds: 600,
      autoApprove: true,
      createdBy: null,
    })
    context.services.enrollment.enroll(enrollmentInput(machineId, { token: tokenA.token }))
    const tokenB = context.services.enrollment.createToken({
      label: 'keep',
      ttlSeconds: 600,
      autoApprove: true,
      createdBy: null,
    })
    context.services.enrollment.enroll(enrollmentInput(otherId, { token: tokenB.token }))

    const now = Date.now()
    context.runtime.sqlite
      .prepare(
        `INSERT INTO telemetry_snapshots
          (machine_id, session_id, boot_id, sequence, observed_at, cpu_pct, cpu_user_pct,
           cpu_system_pct, cpu_iowait_pct, cpu_steal_pct, memory_total_bytes, memory_used_bytes,
           memory_available_bytes, swap_total_bytes, swap_used_bytes, uptime_seconds)
         VALUES (?, 'sess-a', 'boot-a', 1, ?, 1, 1, 0, 0, 0, 100, 50, 50, 0, 0, 10)`,
      )
      .run(machineId, now)
    context.runtime.sqlite
      .prepare(
        `INSERT INTO telemetry_snapshots
          (machine_id, session_id, boot_id, sequence, observed_at, cpu_pct, cpu_user_pct,
           cpu_system_pct, cpu_iowait_pct, cpu_steal_pct, memory_total_bytes, memory_used_bytes,
           memory_available_bytes, swap_total_bytes, swap_used_bytes, uptime_seconds)
         VALUES (?, 'sess-b', 'boot-b', 1, ?, 1, 1, 0, 0, 0, 100, 50, 50, 0, 0, 10)`,
      )
      .run(otherId, now)
    const insertRollup = context.runtime.sqlite.prepare(
      `INSERT INTO latency_rollups
        (source_machine_id, target_machine_id, transport, method, resolution, bucket)
       VALUES (?, ?, 'lan', 'icmp', '1m', ?)`,
    )
    insertRollup.run(machineId, otherId, now)
    insertRollup.run(otherId, machineId, now)
    insertRollup.run(otherId, otherId, now)
    const insertJob = context.runtime.sqlite.prepare(
      `INSERT INTO provisioning_jobs (id, machine_id, type, status, created_at, updated_at)
       VALUES (?, ?, 'operation', 'completed', ?, ?)`,
    )
    insertJob.run('job-a', machineId, now, now)
    insertJob.run('job-b', otherId, now, now)

    context.services.telemetry.recordProcesses(machineId, now, now, 1, [
      {
        pid: 1,
        startedAt: now - 1_000,
        name: 'init',
        command: 'init',
        state: 'S',
        threads: 1,
        cpuPct: 0,
        cpuLazyPct: 0,
        memoryBytes: 1024,
        memoryPct: 0.1,
      },
    ])
    expect(context.services.telemetry.latestProcesses(machineId)).not.toBeNull()

    const events: string[] = []
    context.services.bus.on('agent.credential.revoked', ({ machineId: id }) =>
      events.push(`revoked:${id}`),
    )
    context.services.bus.on('machine.removed', ({ machineId: id }) => events.push(`removed:${id}`))

    const response = await app().request(`/api/v1/machines/${machineId}`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ force: true }),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      removed: true,
      agentUninstalled: false,
      localOnly: true,
    })

    expect(
      context.runtime.db.select().from(machines).where(eq(machines.id, machineId)).get(),
    ).toBeUndefined()
    expect(
      context.runtime.db.select().from(machines).where(eq(machines.id, otherId)).get(),
    ).toBeDefined()
    expect(
      context.runtime.db
        .select()
        .from(telemetrySnapshots)
        .where(eq(telemetrySnapshots.machineId, machineId))
        .all(),
    ).toHaveLength(0)
    expect(
      context.runtime.db
        .select()
        .from(telemetrySnapshots)
        .where(eq(telemetrySnapshots.machineId, otherId))
        .all(),
    ).toHaveLength(1)
    expect(
      context.runtime.sqlite
        .prepare(
          `SELECT count(*) AS count FROM latency_rollups
           WHERE source_machine_id = ? OR target_machine_id = ?`,
        )
        .get(machineId, machineId),
    ).toEqual({ count: 0 })
    expect(
      context.runtime.sqlite
        .prepare(
          `SELECT count(*) AS count FROM latency_rollups
           WHERE source_machine_id = ? AND target_machine_id = ?`,
        )
        .get(otherId, otherId),
    ).toEqual({ count: 1 })
    expect(
      context.runtime.db
        .select()
        .from(provisioningJobs)
        .where(eq(provisioningJobs.machineId, machineId))
        .all(),
    ).toHaveLength(0)
    expect(
      context.runtime.db
        .select()
        .from(provisioningJobs)
        .where(eq(provisioningJobs.machineId, otherId))
        .all(),
    ).toHaveLength(1)
    expect(
      context.runtime.sqlite
        .prepare(`SELECT count(*) AS count FROM enrollment_tokens WHERE used_by_machine_id = ?`)
        .get(machineId),
    ).toEqual({ count: 0 })
    expect(
      context.runtime.sqlite
        .prepare(`SELECT count(*) AS count FROM machine_credentials WHERE machine_id = ?`)
        .get(machineId),
    ).toEqual({ count: 0 })
    expect(context.services.telemetry.latestProcesses(machineId)).toBeNull()
    expect(events).toEqual([`revoked:${machineId}`, `removed:${machineId}`])
    const audit = context.services.audit
      .list(20)
      .find((entry) => entry.action === 'machine.removed' && entry.targetId === machineId)
    expect(audit?.details).toEqual({ agentUninstalled: false, localOnly: true })
  })

  test('default deletion sends self_uninstall and deletes only after acknowledgement', async () => {
    Object.assign(context.services.config, {
      operatingMode: 'managed',
      managementEnabled: true,
    })
    const token = context.services.enrollment.createToken({
      label: 'uninstall',
      ttlSeconds: 600,
      autoApprove: true,
      createdBy: null,
    })
    const machineId = crypto.randomUUID()
    context.services.enrollment.enroll(enrollmentInput(machineId, { token: token.token }))
    context.runtime.db
      .update(machines)
      .set({
        status: 'online',
        monitoringEnabled: true,
        capabilities: ['commands', 'self-uninstall'],
      })
      .where(eq(machines.id, machineId))
      .run()

    const sent: unknown[] = []
    context.services.commands.attach((targetId, message) => {
      sent.push(message)
      if (message.type === 'command') {
        expect(message.command).toBe('self_uninstall')
        expect(message.payload).toEqual({ requestedBy: 'user-admin' })
        queueMicrotask(() => {
          context.services.commands.complete(
            targetId,
            message.requestId,
            true,
            { requested: true },
            null,
          )
        })
      }
      return true
    })

    const response = await app().request(`/api/v1/machines/${machineId}`, { method: 'DELETE' })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      removed: true,
      agentUninstalled: true,
      localOnly: false,
    })
    expect(sent).toHaveLength(1)
    expect(
      context.runtime.db.select().from(machines).where(eq(machines.id, machineId)).get(),
    ).toBeUndefined()
    expect(
      context.runtime.sqlite
        .prepare(`SELECT count(*) AS count FROM agent_commands WHERE machine_id = ?`)
        .get(machineId),
    ).toEqual({ count: 0 })
    const audit = context.services.audit
      .list(20)
      .find((entry) => entry.action === 'machine.removed' && entry.targetId === machineId)
    expect(audit?.details).toEqual({ agentUninstalled: true, localOnly: false })
  })

  test('Windows remote self-uninstall requires per-machine remote management; force remains local-only', async () => {
    Object.assign(context.services.config, {
      operatingMode: 'managed',
      managementEnabled: true,
    })
    const token = context.services.enrollment.createToken({
      label: 'windows-unmanaged',
      ttlSeconds: 600,
      autoApprove: true,
      createdBy: null,
    })
    const machineId = crypto.randomUUID()
    context.services.enrollment.enroll(
      enrollmentInput(machineId, {
        token: token.token,
        os: 'Windows 11 Pro',
        platform: 'windows',
      }),
    )
    context.runtime.db
      .update(machines)
      .set({
        status: 'online',
        monitoringEnabled: true,
        managementEnabled: false,
        platform: 'windows',
        capabilities: ['commands', 'self-uninstall'],
      })
      .where(eq(machines.id, machineId))
      .run()
    let sent = 0
    context.services.commands.attach(() => {
      sent += 1
      return true
    })

    const blocked = await app().request(`/api/v1/machines/${machineId}`, { method: 'DELETE' })
    expect(blocked.status).toBe(422)
    expect(await blocked.json()).toMatchObject({
      error: { code: 'machine_management_disabled' },
    })
    expect(
      context.runtime.db.select().from(machines).where(eq(machines.id, machineId)).get(),
    ).toBeDefined()
    expect(sent).toBe(0)
    expect(
      context.runtime.sqlite.prepare(`SELECT count(*) AS count FROM agent_commands`).get(),
    ).toEqual({ count: 0 })

    const forced = await app().request(`/api/v1/machines/${machineId}`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ force: true }),
    })
    expect(forced.status).toBe(200)
    expect(await forced.json()).toEqual({
      removed: true,
      agentUninstalled: false,
      localOnly: true,
    })
    expect(
      context.runtime.db.select().from(machines).where(eq(machines.id, machineId)).get(),
    ).toBeUndefined()
  })

  test('remote self-uninstall is disabled in monitoring mode even when the machine is managed; force stays allowed', async () => {
    const token = context.services.enrollment.createToken({
      label: 'monitoring-delete',
      ttlSeconds: 600,
      autoApprove: true,
      createdBy: null,
    })
    const machineId = crypto.randomUUID()
    context.services.enrollment.enroll(enrollmentInput(machineId, { token: token.token }))
    context.runtime.db
      .update(machines)
      .set({
        status: 'online',
        monitoringEnabled: true,
        managementEnabled: true,
        capabilities: ['commands', 'self-uninstall'],
      })
      .where(eq(machines.id, machineId))
      .run()
    let sent = 0
    context.services.commands.attach(() => {
      sent += 1
      return true
    })
    const blocked = await app().request(`/api/v1/machines/${machineId}`, { method: 'DELETE' })
    expect(blocked.status).toBe(403)
    expect(await blocked.json()).toMatchObject({
      error: { code: 'management_disabled' },
    })
    expect(sent).toBe(0)
    expect(
      context.runtime.db.select().from(machines).where(eq(machines.id, machineId)).get(),
    ).toBeDefined()
    expect(
      context.runtime.sqlite.prepare(`SELECT count(*) AS count FROM agent_commands`).get(),
    ).toEqual({ count: 0 })

    const forced = await app().request(`/api/v1/machines/${machineId}`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ force: true }),
    })
    expect(forced.status).toBe(200)
    expect(await forced.json()).toEqual({
      removed: true,
      agentUninstalled: false,
      localOnly: true,
    })
  })

  test('agent refusal keeps the machine and reports the failure', async () => {
    Object.assign(context.services.config, {
      operatingMode: 'managed',
      managementEnabled: true,
    })
    const token = context.services.enrollment.createToken({
      label: 'refuse',
      ttlSeconds: 600,
      autoApprove: true,
      createdBy: null,
    })
    const machineId = crypto.randomUUID()
    context.services.enrollment.enroll(enrollmentInput(machineId, { token: token.token }))
    context.runtime.db
      .update(machines)
      .set({
        status: 'online',
        monitoringEnabled: true,
        capabilities: ['commands', 'self-uninstall'],
      })
      .where(eq(machines.id, machineId))
      .run()
    context.services.commands.attach((targetId, message) => {
      if (message.type === 'command') {
        queueMicrotask(() => {
          context.services.commands.complete(
            targetId,
            message.requestId,
            false,
            null,
            'self-uninstall helper is not installed on this host',
          )
        })
      }
      return true
    })

    const response = await app().request(`/api/v1/machines/${machineId}`, { method: 'DELETE' })
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({
      error: {
        code: 'agent_uninstall_failed',
        message: 'self-uninstall helper is not installed on this host',
      },
    })
    expect(
      context.runtime.db.select().from(machines).where(eq(machines.id, machineId)).get(),
    ).toBeDefined()
  })

  test('missing capability requires explicit local-only deletion', async () => {
    const token = context.services.enrollment.createToken({
      label: 'legacy',
      ttlSeconds: 600,
      autoApprove: true,
      createdBy: null,
    })
    const machineId = crypto.randomUUID()
    context.services.enrollment.enroll(enrollmentInput(machineId, { token: token.token }))
    context.runtime.db
      .update(machines)
      .set({ status: 'online', monitoringEnabled: true, capabilities: ['commands'] })
      .where(eq(machines.id, machineId))
      .run()

    const response = await app().request(`/api/v1/machines/${machineId}`, { method: 'DELETE' })
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({
      error: { code: 'agent_uninstall_unavailable' },
    })
    expect(
      context.runtime.db.select().from(machines).where(eq(machines.id, machineId)).get(),
    ).toBeDefined()
    expect(
      context.runtime.sqlite.prepare(`SELECT count(*) AS count FROM agent_commands`).get(),
    ).toEqual({ count: 0 })
  })

  test('malformed delete bodies are rejected as validation errors', async () => {
    const response = await app().request('/api/v1/machines/00000000-0000-4000-8000-000000000001', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: '{',
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'validation_error' } })
  })
})
