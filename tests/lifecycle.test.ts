import { describe, expect, test } from 'bun:test'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import {
  agentCommands,
  agentReleases,
  appSettings,
  latencyMeasurements,
  latencyTargets,
  machines,
  maintenanceSuppressions,
  sshHostKeys,
} from '../packages/database/src/index.ts'
import { createTestContext, enrollMachine } from './helpers.ts'

function online(context: ReturnType<typeof createTestContext>, id: string) {
  context.services.db
    .update(machines)
    .set({
      status: 'online',
      lastHeartbeatAt: Date.now(),
      lastSeenAt: Date.now(),
      capabilities: ['commands'],
    })
    .where(eq(machines.id, id))
    .run()
}

function configureManagement(context: ReturnType<typeof createTestContext>, id: string) {
  Object.assign(context.services.config, {
    operatingMode: 'provisioning',
    managementEnabled: true,
    provisioningEnabled: true,
    provisioningAllowedHosts: ['10.10.0.10'],
  })
  context.services.db
    .update(machines)
    .set({
      managementEnabled: true,
      sshHost: '10.10.0.10',
      sshPort: 22,
      sshUsername: 'deploy',
      sshCredentialRef: 'agent-deploy',
      sshHostKeyFingerprint: 'SHA256:test',
      passwordlessSudo: true,
      status: 'online',
    })
    .where(eq(machines.id, id))
    .run()
  context.services.db
    .insert(sshHostKeys)
    .values({
      host: '10.10.0.10',
      port: 22,
      keyType: 'ssh-ed25519',
      fingerprint: 'SHA256:test',
      publicKey: `ssh-ed25519 ${Buffer.from('test-key').toString('base64')}`,
      status: 'approved',
      approvedAt: Date.now(),
      approvedBy: 'admin',
    })
    .run()
}

describe('agent operations', () => {
  test('approving a host key links the matching machine fingerprint', () => {
    const context = createTestContext()
    try {
      const machine = enrollMachine(context)
      configureManagement(context, machine.machineId)
      context.services.db
        .update(machines)
        .set({ hostKeyStatus: 'unknown', sshHostKeyFingerprint: null })
        .where(eq(machines.id, machine.machineId))
        .run()
      context.services.db
        .update(sshHostKeys)
        .set({ status: 'pending', approvedAt: null, approvedBy: null })
        .where(eq(sshHostKeys.host, '10.10.0.10'))
        .run()

      context.services.provisioning.approveHostKey('10.10.0.10', 22, 'ssh-ed25519', 'admin')

      const updated = context.services.machines.requireRow(machine.machineId)
      expect(updated.hostKeyStatus).toBe('approved')
      expect(updated.sshHostKeyFingerprint).toBe('SHA256:test')
    } finally {
      context.close()
    }
  })

  test('Windows agent actions require per-machine remote management in policy and enqueue', () => {
    const context = createTestContext({ operatingMode: 'managed' })
    try {
      const machine = enrollMachine(context)
      context.services.db
        .update(machines)
        .set({
          platform: 'windows',
          os: 'Windows 11 Pro',
          status: 'online',
          monitoringEnabled: true,
          managementEnabled: false,
          capabilities: ['commands'],
        })
        .where(eq(machines.id, machine.machineId))
        .run()
      const blockedRow = context.services.machines.requireRow(machine.machineId)
      expect(
        context.services.operations
          .actionsFor(blockedRow)
          .find((item) => item.id === 'agent.refresh_inventory'),
      ).toMatchObject({ available: false, reason: 'Remote management is not enabled' })
      let error: unknown
      try {
        context.services.operations.createOperation({
          machineId: machine.machineId,
          actionId: 'agent.refresh_inventory',
          params: {},
          actor: 'admin',
        })
      } catch (caught) {
        error = caught
      }
      expect(error).toMatchObject({ code: 'machine_management_disabled', status: 422 })
      expect(
        context.services.db
          .select()
          .from(agentCommands)
          .where(eq(agentCommands.machineId, machine.machineId))
          .all(),
      ).toHaveLength(0)

      context.services.db
        .update(machines)
        .set({ managementEnabled: true })
        .where(eq(machines.id, machine.machineId))
        .run()
      const allowedRow = context.services.machines.requireRow(machine.machineId)
      expect(
        context.services.operations
          .actionsFor(allowedRow)
          .find((item) => item.id === 'agent.refresh_inventory'),
      ).toMatchObject({ available: true })
      const job = context.services.operations.createOperation({
        machineId: machine.machineId,
        actionId: 'agent.refresh_inventory',
        params: {},
        actor: 'admin',
      })
      expect(job.action).toBe('agent.refresh_inventory')
    } finally {
      context.close()
    }
  })

  test('queues a scoped agent command with active-operation protection', () => {
    const context = createTestContext({ operatingMode: 'managed' })
    try {
      const machine = enrollMachine(context)
      online(context, machine.machineId)
      const actions = context.services.operations.actionsFor(
        context.services.machines.requireRow(machine.machineId),
      )
      expect(actions.find((action) => action.id === 'agent.refresh_inventory')?.available).toBe(
        true,
      )
      expect(actions.some((action) => action.id === 'agent.update')).toBe(false)
      expect(actions.some((action) => action.id === 'agent.rollback')).toBe(false)

      const job = context.services.operations.createOperation({
        machineId: machine.machineId,
        actionId: 'agent.refresh_inventory',
        params: {},
        actor: 'admin',
      })
      expect(job.type).toBe('operation')
      expect(job.action).toBe('agent.refresh_inventory')
      expect(job.status).toBe('queued')
      const command = context.services.db
        .select()
        .from(agentCommands)
        .where(eq(agentCommands.jobId, job.id))
        .get()
      expect(command?.kind).toBe('refresh_inventory')
      expect(context.services.operations.activeOperation(machine.machineId)).toBe(
        'agent.refresh_inventory',
      )
      expect(() =>
        context.services.operations.createOperation({
          machineId: machine.machineId,
          actionId: 'agent.refresh_services',
          params: {},
          actor: 'admin',
        }),
      ).toThrow('active operation')
      expect(command).not.toBeNull()
      expect(
        context.services.commands.complete(
          machine.machineId,
          command?.id ?? '',
          true,
          {
            refreshed: true,
          },
          null,
        ),
      ).toBe(true)
      const completed = context.services.operations.listJobs(machine.machineId)[0]
      expect(completed?.status).toBe('completed')
      expect(completed?.output).toContain('refreshed')
    } finally {
      context.close()
    }
  })

  test('requires an exact service authorization and typed confirmation', () => {
    const context = createTestContext()
    try {
      const machine = enrollMachine(context)
      configureManagement(context, machine.machineId)
      const row = context.services.machines.requireRow(machine.machineId)
      const before = context.services.operations.actionsFor(row)
      expect(before.find((action) => action.id === 'service.restart')?.available).toBe(false)
      expect(before.find((action) => action.id === 'service.restart')?.reason).toContain(
        'No service actions are authorized',
      )

      context.services.operations.addAuthorization({
        machineId: machine.machineId,
        kind: 'service',
        target: 'jellyfin.service',
        actor: 'admin',
      })
      const after = context.services.operations.actionsFor(
        context.services.machines.requireRow(machine.machineId),
      )
      expect(after.find((action) => action.id === 'service.restart')?.available).toBe(true)

      expect(() =>
        context.services.operations.createOperation({
          machineId: machine.machineId,
          actionId: 'service.restart',
          params: { name: 'postgresql.service' },
          actor: 'admin',
          confirm: 'confirm',
        }),
      ).toThrow('not explicitly authorized')

      expect(() =>
        context.services.operations.createOperation({
          machineId: machine.machineId,
          actionId: 'system.reboot',
          params: {},
          actor: 'admin',
          confirm: 'yes',
        }),
      ).toThrow('Type system.reboot')

      const job = context.services.operations.createOperation({
        machineId: machine.machineId,
        actionId: 'service.restart',
        params: { name: 'jellyfin.service' },
        actor: 'admin',
        confirm: 'confirm',
        idempotencyKey: 'restart-jellyfin-1',
      })
      expect(job.params.name).toBe('jellyfin.service')
      expect(job.params._target).toBeUndefined()
      expect(job.steps.some((step) => step.key === 'execute')).toBe(true)
      const suppression = context.services.db
        .select()
        .from(maintenanceSuppressions)
        .where(eq(maintenanceSuppressions.jobId, job.id))
        .get()
      expect(suppression?.reason).toBe('operation:service.restart')

      const duplicate = context.services.operations.createOperation({
        machineId: machine.machineId,
        actionId: 'service.restart',
        params: { name: 'jellyfin.service' },
        actor: 'admin',
        confirm: 'confirm',
        idempotencyKey: 'restart-jellyfin-1',
      })
      expect(duplicate.id).toBe(job.id)

      const changed = context.services.operations.updateManagement(
        machine.machineId,
        { host: '10.10.0.11' },
        'admin',
      )
      expect(changed.hostKeyFingerprint).toBeNull()
      expect(changed.hostKeyApproved).toBe(false)
      expect(changed.passwordlessSudo).toBeNull()
    } finally {
      context.close()
    }
  })
})

describe('distributed latency', () => {
  test('accepts only approved directional targets and stores latest/history', () => {
    const context = createTestContext()
    try {
      const source = enrollMachine(context)
      const target = enrollMachine(context)
      context.services.db
        .update(machines)
        .set({ ipAddresses: ['100.64.0.2'] })
        .where(eq(machines.id, target.machineId))
        .run()

      const targetDto = context.services.latency.addTarget({
        sourceMachineId: source.machineId,
        targetMachineId: target.machineId,
        transport: 'tailscale',
        method: 'tailscale',
        address: '100.64.0.2',
        actor: 'admin',
      })
      expect(targetDto.address).toBe('100.64.0.2')

      expect(() =>
        context.services.latency.addTarget({
          sourceMachineId: source.machineId,
          targetMachineId: target.machineId,
          transport: 'tailscale',
          method: 'tailscale',
          address: '100.64.0.99',
          actor: 'admin',
        }),
      ).toThrow('not present in the target machine inventory')

      const base = {
        targetMachineId: target.machineId,
        transport: 'tailscale' as const,
        method: 'tailscale' as const,
        address: '100.64.0.2',
        minRttMs: 3,
        avgRttMs: 4,
        maxRttMs: 5,
        jitterMs: 0.5,
        packetLossPct: 0,
        probeCount: 5,
        successCount: 5,
        reachable: true,
        directConnection: true,
        relayed: false,
        error: null,
      }
      const now = Date.now()
      const accepted = context.services.latency.ingest(
        source.machineId,
        {
          type: 'latency_report',
          bootId: 'boot-source',
          sessionId: 'session-source',
          batchId: randomUUID(),
          observedAt: now,
          measurements: [{ ...base, observedAt: now }],
        },
        'session-source',
      )
      expect(accepted).toEqual({ accepted: 1, rejected: 0 })

      const rejected = context.services.latency.ingest(
        source.machineId,
        {
          type: 'latency_report',
          bootId: 'boot-source',
          sessionId: 'session-source',
          batchId: randomUUID(),
          observedAt: now,
          measurements: [{ ...base, address: '100.64.0.99', observedAt: now }],
        },
        'session-source',
      )
      expect(rejected).toEqual({ accepted: 0, rejected: 1 })

      // An older, valid observation is retained historically but cannot overwrite current state.
      context.services.latency.ingest(
        source.machineId,
        {
          type: 'latency_report',
          bootId: 'boot-source',
          sessionId: 'session-source',
          batchId: randomUUID(),
          observedAt: now - 60_000,
          measurements: [{ ...base, avgRttMs: 900, observedAt: now - 60_000 }],
        },
        'session-source',
      )
      expect(context.services.db.select().from(latencyMeasurements).all()).toHaveLength(2)

      const matrix = context.services.latency.matrix({ transport: 'tailscale' })
      const cell = matrix.cells.find(
        (item) =>
          item.sourceMachineId === source.machineId && item.targetMachineId === target.machineId,
      )
      expect(cell?.avgRttMs).toBe(4)
      expect(cell?.configured).toBe(true)
      expect(cell?.stale).toBe(false)

      const history = context.services.latency.history({
        sourceMachineId: source.machineId,
        targetMachineId: target.machineId,
        from: now - 3_600_000,
        to: now + 1000,
      })
      expect(history.points).toHaveLength(2)
      expect(history.points[0]?.avg).toBe(900)
      expect(history.points[1]?.avg).toBe(4)
      expect(history.resolution).toBe('raw')
    } finally {
      context.close()
    }
  })
  test('creates bidirectional Tailscale defaults and preserves disabled defaults', () => {
    const context = createTestContext()
    try {
      const source = enrollMachine(context)
      const target = enrollMachine(context)
      context.services.db
        .update(machines)
        .set({ ipAddresses: ['100.64.0.1'] })
        .where(eq(machines.id, source.machineId))
        .run()
      context.services.db
        .update(machines)
        .set({ ipAddresses: ['100.64.0.2'] })
        .where(eq(machines.id, target.machineId))
        .run()

      expect(context.services.latency.reconcileDefaults()).toBe(2)
      const forward = context.services.latency
        .targets(source.machineId)
        .find((row) => row.targetMachineId === target.machineId)
      const reverse = context.services.latency
        .targets(target.machineId)
        .find((row) => row.sourceMachineId === target.machineId)
      expect(forward?.isDefault).toBe(true)
      expect(forward?.transport).toBe('tailscale')
      expect(forward?.method).toBe('tailscale')
      expect(forward?.address).toBe('100.64.0.2')
      expect(reverse?.address).toBe('100.64.0.1')
      expect(reverse?.isDefault).toBe(true)

      const matrix = context.services.latency.matrix({ transport: 'tailscale' })
      expect(
        matrix.cells.find((cell) => cell.sourceMachineId === source.machineId)?.configured,
      ).toBe(true)
      expect(context.services.latency.matrix({ transport: 'tailscale' }).cells).toHaveLength(2)
      const plan = context.services.latency.planFor(source.machineId)
      expect(plan.targets).toHaveLength(1)
      expect(plan.revision.length).toBeLessThanOrEqual(128)
      expect(context.services.latency.reconcileDefaults()).toBe(0)
      expect(context.services.latency.targets()).toHaveLength(2)

      context.services.db.update(latencyTargets).set({ enabled: false }).run()
      context.services.db
        .delete(appSettings)
        .where(eq(appSettings.key, 'latency_defaults_initialized'))
        .run()
      expect(context.services.latency.reconcileDefaults()).toBe(2)
      expect(context.services.latency.targets().every((row) => row.enabled)).toBe(true)

      context.services.latency.setTargetEnabled(forward?.id ?? '', false, 'admin')
      context.services.latency.reconcileDefaults()
      const disabled = context.services.latency
        .targets(source.machineId)
        .find((row) => row.id === forward?.id)
      expect(disabled?.enabled).toBe(false)
      expect(() => context.services.latency.removeTarget(forward?.id ?? '')).toThrow('managed')
    } finally {
      context.close()
    }
  })
})

describe('signed agent lifecycle', () => {
  test('syncs a checksum-verified release and creates a canary-first rollout', async () => {
    const context = createTestContext()
    try {
      const machine = enrollMachine(context)
      configureManagement(context, machine.machineId)
      const artifact = Buffer.from('fake-agent-binary-for-metadata-tests')
      const artifactFile = 'monitoring-agent-0.2.0-linux-x64'
      mkdirSync(path.join(context.dir, 'artifacts'), { recursive: true })
      writeFileSync(path.join(context.dir, 'artifacts', artifactFile), artifact)
      writeFileSync(
        path.join(context.dir, 'artifacts', 'manifest.json'),
        JSON.stringify({
          releases: [
            {
              version: '0.2.0',
              arch: 'amd64',
              checksum: createHash('sha256').update(artifact).digest('hex'),
              sizeBytes: artifact.byteLength,
              protocolVersion: 1,
              buildTimestamp: Date.now(),
              artifactFile,
              channel: 'stable',
              notes: 'test release',
            },
          ],
        }),
      )
      expect(await context.services.releases.syncFromArtifacts()).toBe(1)
      const release = context.services.releases.list()[0]
      expect(release?.version).toBe('0.2.0')
      expect(release?.verified).toBe(true)

      const preview = context.services.releases.preview({ releaseId: release?.id ?? '' })
      expect(preview.eligible.map((item) => item.machineId)).toContain(machine.machineId)
      expect(preview.canaryMachineId).toBe(machine.machineId)

      const rollout = await context.services.rollouts.create({
        name: 'test canary',
        releaseId: release?.id ?? '',
        machineIds: [machine.machineId],
        actor: 'admin',
      })
      expect(rollout.status).toBe('running')
      expect(rollout.jobs).toHaveLength(1)
      expect(rollout.jobs[0]?.type).toBe('update')
      expect(rollout.jobs[0]?.releaseId).toBe(release?.id ?? null)
      expect(context.services.operations.activeOperation(machine.machineId)).toBe('agent.update')

      const paused = context.services.rollouts.pause(rollout.id, 'admin')
      expect(paused.status).toBe('paused')
      const resumed = context.services.rollouts.resume(rollout.id, 'admin')
      expect(resumed.status).toBe('running')
      const cancelled = context.services.rollouts.cancel(rollout.id, 'admin')
      expect(cancelled.status).toBe('cancelled')

      // Explicit rollback must persist the previous release as the installed target.
      const now = Date.now()
      const previous = context.services.db
        .insert(agentReleases)
        .values({
          id: randomUUID(),
          version: '0.1.0',
          arch: 'amd64',
          checksum: 'a'.repeat(64),
          sizeBytes: 1,
          protocolVersion: 1,
          buildTimestamp: now - 86_400_000,
          artifactPath: '/tmp/previous-agent',
          manifest: '{}',
          createdAt: now,
        })
        .returning()
        .get()
      const rollback = await context.services.provisioning.createUpdateJob(
        machine.machineId,
        release?.id ?? '',
        'admin',
        { action: 'agent.rollback', previousReleaseId: previous.id },
      )
      expect(rollback.releaseId).toBe(previous.id)
      expect(rollback.previousReleaseId).toBe(previous.id)
    } finally {
      context.close()
    }
  })
})
