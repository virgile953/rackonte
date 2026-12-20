import { describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { Step } from '../apps/server/src/modules/provisioning/lifecycle.ts'
import type { ProvisioningWorkerContext } from '../apps/server/src/services/provisioning/worker/context.ts'
import { runInstall } from '../apps/server/src/services/provisioning/worker/install.ts'
import { ProvisioningJobStore } from '../apps/server/src/services/provisioning/worker/job-store.ts'
import { runOperation } from '../apps/server/src/services/provisioning/worker/operation.ts'
import { machines, provisioningJobs, rollouts } from '../packages/database/src/index.ts'
import { createTestContext, enrollMachine, type TestContext } from './helpers.ts'

const steps = (): Step[] => [
  { key: 'connect', label: 'Connect', status: 'pending', detail: null, at: null },
  { key: 'host-key', label: 'Host key', status: 'pending', detail: null, at: null },
  { key: 'detect', label: 'Detect', status: 'pending', detail: null, at: null },
  { key: 'install', label: 'Install', status: 'pending', detail: null, at: null },
]

function addJob(
  context: TestContext,
  overrides: Partial<typeof provisioningJobs.$inferInsert> = {},
): string {
  const id = randomUUID()
  const now = Date.now()
  context.services.db
    .insert(provisioningJobs)
    .values({
      id,
      type: 'install',
      status: 'queued',
      steps: steps(),
      createdAt: now,
      updatedAt: now,
      ...overrides,
    })
    .run()
  return id
}

function workerContext(
  context: TestContext,
  sshResults: Array<{ code: number; stdout: string; stderr: string; timedOut: boolean }>,
): { ctx: ProvisioningWorkerContext; calls: string[] } {
  const calls: string[] = []
  const ctx: ProvisioningWorkerContext = {
    db: context.services.db,
    config: context.services.config,
    enrollment: context.services.enrollment,
    service: context.services.provisioning,
    store: new ProvisioningJobStore(
      context.services.db,
      context.services.bus,
      context.services.logger,
    ),
    logger: context.services.logger,
    ssh: () => ({
      run: async (command) => {
        calls.push(command)
        return sshResults.shift() ?? { code: 0, stdout: '', stderr: '', timedOut: false }
      },
    }),
  }
  return { ctx, calls }
}

function jobRow(context: TestContext, id: string): typeof provisioningJobs.$inferSelect {
  return context.services.db
    .select()
    .from(provisioningJobs)
    .where(eq(provisioningJobs.id, id))
    .get() as typeof provisioningJobs.$inferSelect
}

describe('provisioning job store', () => {
  test('claims a job exactly once under concurrent workers', () => {
    const context = createTestContext({ operatingMode: 'provisioning' })
    try {
      const machine = enrollMachine(context)
      const id = addJob(context, {
        machineId: machine.machineId,
        type: 'operation',
        action: 'management.test',
      })
      const store = new ProvisioningJobStore(
        context.services.db,
        context.services.bus,
        context.services.logger,
      )
      const first = store.claim(1_000)
      const second = store.claim(1_000)
      expect(first?.id).toBe(id)
      expect(second).toBeNull()
      expect(jobRow(context, id)).toMatchObject({
        status: 'running',
        attempt: 1,
        leaseUntil: 1_000 + 10 * 60_000,
      })
    } finally {
      context.close()
    }
  })

  test('does not claim cancelled or deferred work', () => {
    const context = createTestContext({ operatingMode: 'provisioning' })
    try {
      const machine = enrollMachine(context)
      const cancelledId = addJob(context, { machineId: machine.machineId, cancelRequested: true })
      context.services.provisioning.cancelJob(cancelledId)
      const deferredId = addJob(context, {
        machineId: machine.machineId,
        deferredUntil: Date.now() + 60_000,
      })
      const store = new ProvisioningJobStore(
        context.services.db,
        context.services.bus,
        context.services.logger,
      )
      expect(store.claim(Date.now())).toBeNull()
      expect(jobRow(context, cancelledId).status).toBe('cancelled')
      expect(jobRow(context, deferredId).status).toBe('queued')
    } finally {
      context.close()
    }
  })

  test('recovers expired leases without touching active or cancelled work', () => {
    const context = createTestContext({ operatingMode: 'provisioning' })
    try {
      const machine = enrollMachine(context)
      const expired = addJob(context, {
        machineId: machine.machineId,
        status: 'running',
        leaseUntil: Date.now() - 1,
      })
      const active = addJob(context, {
        machineId: machine.machineId,
        status: 'running',
        leaseUntil: Date.now() + 60_000,
      })
      const cancelled = addJob(context, {
        machineId: machine.machineId,
        status: 'running',
        leaseUntil: Date.now() - 1,
        cancelRequested: true,
      })
      const store = new ProvisioningJobStore(
        context.services.db,
        context.services.bus,
        context.services.logger,
      )
      store.recoverInterrupted()
      expect(jobRow(context, expired).status).toBe('retrying')
      expect(jobRow(context, active).status).toBe('running')
      expect(jobRow(context, cancelled).status).toBe('cancelled')
    } finally {
      context.close()
    }
  })

  test('preserves terminal status against duplicate completion and failure', () => {
    const context = createTestContext({ operatingMode: 'provisioning' })
    try {
      const machine = enrollMachine(context)
      const id = addJob(context, { machineId: machine.machineId, status: 'running' })
      const store = new ProvisioningJobStore(
        context.services.db,
        context.services.bus,
        context.services.logger,
      )
      const list = steps()
      store.succeed(id, list)
      store.succeed(id, list)
      store.fail(id, list, 'late failure')
      expect(jobRow(context, id).status).toBe('completed')
      expect(jobRow(context, id).error).toBeNull()
    } finally {
      context.close()
    }
  })

  test('finalizes a rollout when its last job succeeds', () => {
    const context = createTestContext({ operatingMode: 'provisioning' })
    try {
      const rolloutId = randomUUID()
      const now = Date.now()
      context.services.db
        .insert(rollouts)
        .values({
          id: rolloutId,
          name: 'completion test',
          status: 'running',
          options: { stopOnFailure: false },
          createdAt: now,
          startedAt: now,
          updatedAt: now,
        })
        .run()
      const first = addJob(context, { rolloutId })
      const second = addJob(context, { rolloutId })
      const store = new ProvisioningJobStore(
        context.services.db,
        context.services.bus,
        context.services.logger,
      )
      const claimed = [store.claim(now)!, store.claim(now)!]
      expect(new Set(claimed.map((job) => job.id))).toEqual(new Set([first, second]))
      const rolloutRow = () =>
        context.services.db.select().from(rollouts).where(eq(rollouts.id, rolloutId)).get()

      store.succeed(claimed[0]!.id, steps())
      expect(rolloutRow()).toMatchObject({ status: 'running', finishedAt: null })
      store.succeed(claimed[1]!.id, steps())
      expect(rolloutRow()).toMatchObject({ status: 'completed' })
      expect(rolloutRow()?.finishedAt).toEqual(expect.any(Number))
    } finally {
      context.close()
    }
  })

  test('keeps a rollout paused when its last job fails without stop-on-failure', () => {
    const context = createTestContext({ operatingMode: 'provisioning' })
    try {
      const rolloutId = randomUUID()
      const now = Date.now()
      context.services.db
        .insert(rollouts)
        .values({
          id: rolloutId,
          name: 'failure test',
          status: 'running',
          options: { stopOnFailure: false },
          createdAt: now,
          startedAt: now,
          updatedAt: now,
        })
        .run()
      const id = addJob(context, { rolloutId, status: 'running' })
      const store = new ProvisioningJobStore(
        context.services.db,
        context.services.bus,
        context.services.logger,
      )
      store.fail(id, null, 'simulated failure')
      expect(
        context.services.db.select().from(rollouts).where(eq(rollouts.id, rolloutId)).get(),
      ).toMatchObject({ status: 'paused', finishedAt: null })
    } finally {
      context.close()
    }
  })

  test('reconciles stale terminal rollouts without touching active work', () => {
    const context = createTestContext({ operatingMode: 'provisioning' })
    try {
      const now = Date.now()
      const staleId = randomUUID()
      const activeId = randomUUID()
      context.services.db
        .insert(rollouts)
        .values([
          {
            id: staleId,
            name: 'stale rollout',
            status: 'running',
            options: {},
            createdAt: now,
            startedAt: now,
            updatedAt: now,
          },
          {
            id: activeId,
            name: 'active rollout',
            status: 'running',
            options: {},
            createdAt: now,
            startedAt: now,
            updatedAt: now,
          },
        ])
        .run()
      addJob(context, { rolloutId: staleId, status: 'completed' })
      addJob(context, { rolloutId: activeId, status: 'queued' })
      expect(context.services.rollouts.reconcileTerminal()).toBe(1)
      const rows = context.services.db.select().from(rollouts).all()
      expect(rows.find((row) => row.id === staleId)).toMatchObject({
        status: 'completed',
      })
      expect(rows.find((row) => row.id === staleId)?.finishedAt).toEqual(expect.any(Number))
      expect(rows.find((row) => row.id === activeId)).toMatchObject({
        status: 'running',
        finishedAt: null,
      })
    } finally {
      context.close()
    }
  })

  test('requeues paused continuation jobs when retrying a failed rollout', () => {
    const context = createTestContext({ operatingMode: 'provisioning' })
    try {
      const now = Date.now()
      const rolloutId = randomUUID()
      context.services.db
        .insert(rollouts)
        .values({
          id: rolloutId,
          name: 'retry rollout',
          status: 'paused',
          options: {},
          createdAt: now,
          startedAt: now,
          updatedAt: now,
        })
        .run()
      const failed = addJob(context, { rolloutId, status: 'failed' })
      const paused = addJob(context, { rolloutId, status: 'paused' })
      const retried = context.services.rollouts.retryFailed(rolloutId, 'admin')
      expect(retried.status).toBe('running')
      expect(jobRow(context, failed).status).toBe('retrying')
      expect(jobRow(context, paused).status).toBe('queued')
    } finally {
      context.close()
    }
  })
})

describe('provisioning worker boundaries', () => {
  test('records an isolated SSH failure without touching a host', async () => {
    const context = createTestContext({
      operatingMode: 'provisioning',
      provisioningAllowedHosts: ['10.10.0.10'],
    })
    try {
      const machine = enrollMachine(context)
      const id = addJob(context, {
        machineId: machine.machineId,
        host: '10.10.0.10',
        port: 22,
        username: 'monitor',
        credentialRef: 'key-1',
        hostKeyFingerprint: 'SHA256:test',
      })
      const { ctx, calls } = workerContext(context, [
        { code: 255, stdout: '', stderr: 'no route to host', timedOut: false },
      ])
      await runInstall(ctx, jobRow(context, id))
      expect(calls).toEqual(['true'])
      expect(jobRow(context, id)).toMatchObject({
        status: 'failed',
        error: 'SSH connection failed',
      })
      expect(jobRow(context, id).steps).toContainEqual(
        expect.objectContaining({ key: 'connect', status: 'failed' }),
      )
    } finally {
      context.close()
    }
  })

  test('cancellation before execution terminalizes the job without connecting', async () => {
    const context = createTestContext({ operatingMode: 'provisioning' })
    try {
      const machine = enrollMachine(context)
      const id = addJob(context, {
        machineId: machine.machineId,
        host: '10.10.0.10',
        port: 22,
        username: 'monitor',
        credentialRef: 'key-1',
        hostKeyFingerprint: 'SHA256:test',
        cancelRequested: true,
      })
      const { ctx, calls } = workerContext(context, [])
      await runInstall(ctx, jobRow(context, id))
      expect(calls).toEqual([])
      expect(jobRow(context, id)).toMatchObject({
        status: 'cancelled',
        error: 'Provisioning cancelled by administrator',
      })
    } finally {
      context.close()
    }
  })

  test('revalidates management boundaries before dispatching operations', async () => {
    const context = createTestContext({ operatingMode: 'provisioning' })
    try {
      const machine = enrollMachine(context)
      context.services.db
        .update(machines)
        .set({ managementEnabled: false })
        .where(eq(machines.id, machine.machineId))
        .run()
      const id = addJob(context, {
        machineId: machine.machineId,
        type: 'operation',
        action: 'management.test',
      })
      const { ctx, calls } = workerContext(context, [])
      await runOperation(ctx, jobRow(context, id))
      expect(calls).toEqual([])
      expect(jobRow(context, id)).toMatchObject({
        status: 'failed',
        error: 'Remote management was disabled after this job was queued',
      })
    } finally {
      context.close()
    }
  })
})
