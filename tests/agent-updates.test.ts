import { afterEach, describe, expect, test } from 'bun:test'
import { createHash, sign } from 'node:crypto'
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { and, eq } from 'drizzle-orm'
import { createApp } from '../apps/server/src/app.ts'
import type { Auth } from '../apps/server/src/auth/config.ts'
import { demoMutationAllowed } from '../apps/server/src/http/demo-mode.ts'
import { handleAgentUpdateListenerRequest } from '../apps/server/src/modules/agent-updates/listener.ts'
import { AGENT_UPDATE_CONFIRMATION_TIMEOUT_MS } from '../apps/server/src/services/agent-updates/service.ts'
import { DemoModeError } from '../apps/server/src/services/execution.ts'
import { resolveDeploymentEligibility } from '../apps/server/src/services/software-updates/compatibility.ts'
import {
  agentCommands,
  agentReleases,
  agentUpdateJobs,
  agentUpdateTransitions,
  machines,
  provisioningJobs,
  releaseCatalogCache,
  rollouts,
  sshHostKeys,
} from '../packages/database/src/index.ts'
import {
  AGENT_UPDATE_CAPABILITY,
  AgentUpdateCommandPayloadSchema,
  AnnouncementSchema,
  PLATFORM_WINDOWS_CAPABILITY,
} from '../packages/protocol/src/index.ts'
import {
  createTestSigningIdentity,
  MockReleaseRepository,
  type TestSigningIdentity,
} from './helpers/mock-release-repo.ts'
import { createTestContext, enrollMachine, type TestContext } from './helpers.ts'

const cleanup: Array<() => void> = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) {
    try {
      fn()
    } catch {
      // best effort
    }
  }
})

function contextWith(
  identity?: TestSigningIdentity,
  overrides: Record<string, unknown> = {},
): TestContext {
  const context = createTestContext({
    ...(identity ? { agentSigningPublicKey: identity.publicKey } : {}),
    ...overrides,
  })
  Object.assign(context.services.config, {
    operatingMode: 'managed',
    managementEnabled: true,
    provisioningEnabled: false,
    demoMode: false,
    ...overrides,
  })
  cleanup.push(() => {
    context.services.softwareUpdates.stop()
    context.close()
  })
  return context
}

function fakeAuth(role: 'admin' | 'viewer' | null, ageMs = 0): Auth {
  const session =
    role === null
      ? null
      : {
          user: {
            id: `user-${role}`,
            name: role,
            email: `${role}@example.com`,
            role,
            twoFactorEnabled: false,
          },
          session: {
            id: `session-${role}-${ageMs}`,
            userId: `user-${role}`,
            createdAt: new Date(Date.now() - ageMs),
            updatedAt: new Date(Date.now() - ageMs),
            expiresAt: new Date(Date.now() + 3_600_000),
            token: 'token',
          },
        }
  return {
    api: {
      getSession: async () => session,
      signOut: async () => Response.json({ success: true }),
    },
    handler: async () => Response.json({ ok: true }),
  } as unknown as Auth
}

async function waitFor<T>(
  label: string,
  timeoutMs: number,
  probe: () => T | null | undefined | false,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = probe()
    if (value) return value
    await Bun.sleep(10)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function writeSignedManifest(
  context: TestContext,
  identity: TestSigningIdentity,
  releases: Array<{ version: string; bytes: Buffer }>,
): void {
  const entries = releases.map((release) => ({
    version: release.version,
    platform: 'windows',
    arch: 'amd64',
    checksum: createHash('sha256').update(release.bytes).digest('hex'),
    sizeBytes: release.bytes.length,
    protocolVersion: 1,
    buildTimestamp: Date.parse('2026-01-01T00:00:00.000Z'),
    notes: `Windows agent ${release.version}`,
    channel: 'stable',
    artifactFile: `monitoring-agent-${release.version}-windows-amd64.exe`,
  }))
  const signature = sign(null, Buffer.from(JSON.stringify(entries)), identity.privateKey).toString(
    'base64',
  )
  mkdirSync(context.services.config.artifactsDir, { recursive: true })
  writeFileSync(
    path.join(context.services.config.artifactsDir, 'manifest.json'),
    JSON.stringify({ version: releases[0]?.version ?? '0.9.0', releases: entries, signature }),
  )
}

function registerWindowsRelease(
  context: TestContext,
  identity: TestSigningIdentity,
  version: string,
  bytes: Buffer,
): { id: string; checksum: string; artifactPath: string } {
  const artifactDir = path.join(context.dir, 'artifacts-source')
  mkdirSync(artifactDir, { recursive: true })
  const artifactPath = path.join(artifactDir, `monitoring-agent-${version}-windows-amd64.exe`)
  writeFileSync(artifactPath, bytes)
  const checksum = createHash('sha256').update(bytes).digest('hex')
  context.services.releases.registerVerifiedArtifact({
    version,
    arch: 'amd64',
    platform: 'windows',
    checksum,
    sizeBytes: bytes.length,
    protocolVersion: 1,
    buildTimestamp: Date.parse('2026-01-01T00:00:00.000Z'),
    notes: `Windows agent ${version}`,
    channel: 'stable',
    artifactFile: path.basename(artifactPath),
    artifactPath,
  })
  const row = context.runtime.db
    .select()
    .from(agentReleases)
    .where(
      and(
        eq(agentReleases.version, version),
        eq(agentReleases.platform, 'windows'),
        eq(agentReleases.arch, 'amd64'),
      ),
    )
    .get()
  if (!row) throw new Error(`release ${version} not registered`)
  void identity
  return { id: row.id, checksum, artifactPath }
}

function enrollWindows(
  context: TestContext,
  options: { version?: string; capabilities?: string[]; status?: string } = {},
): { machineId: string; credential: string } {
  const token = context.services.enrollment.createToken({
    label: 'win-update',
    ttlSeconds: 600,
    autoApprove: true,
    createdBy: null,
  })
  const result = context.services.enrollment.enroll({
    token: token.token,
    machineId: crypto.randomUUID(),
    hostname: 'win-update',
    arch: 'x86_64',
    os: 'Windows 11 Pro',
    osVersion: '10.0.22631',
    kernel: '10.0.22631',
    agentVersion: options.version ?? '0.8.0',
    protocolVersion: 1,
    platform: 'windows',
  })
  context.runtime.db
    .update(machines)
    .set({
      status: options.status ?? 'online',
      monitoringEnabled: true,
      managementEnabled: true,
      platform: 'windows',
      architecture: 'x86_64',
      os: 'Windows 11 Pro',
      agentVersion: options.version ?? '0.8.0',
      protocolVersion: 1,
      capabilities: options.capabilities ?? [
        'commands',
        AGENT_UPDATE_CAPABILITY,
        PLATFORM_WINDOWS_CAPABILITY,
      ],
    })
    .where(eq(machines.id, result.machineId))
    .run()
  return { machineId: result.machineId, credential: result.credential }
}

function attachSender(
  context: TestContext,
): Array<{ machineId: string; message: Record<string, unknown> }> {
  const sent: Array<{ machineId: string; message: Record<string, unknown> }> = []
  context.services.commands.attach((machineId, message) => {
    sent.push({ machineId, message: message as unknown as Record<string, unknown> })
    return true
  })
  return sent
}

async function expectErrorCode(run: () => unknown, code: string): Promise<void> {
  try {
    await run()
  } catch (error) {
    expect((error as { code?: string }).code).toBe(code)
    return
  }
  throw new Error(`Expected error code ${code}`)
}

function setupReleaseContext(versions = ['0.9.0']) {
  const identity = createTestSigningIdentity()
  const context = contextWith(identity)
  const artifacts = new Map<string, Buffer>()
  const releases: Array<{ version: string; bytes: Buffer }> = []
  for (const version of versions) {
    const bytes = Buffer.from(`windows-agent-${version}-binary`)
    artifacts.set(version, bytes)
    releases.push({ version, bytes })
  }
  writeSignedManifest(context, identity, releases)
  const registered = new Map<string, { id: string; checksum: string; artifactPath: string }>()
  for (const release of releases) {
    registered.set(
      release.version,
      registerWindowsRelease(context, identity, release.version, release.bytes),
    )
  }
  return { identity, context, artifacts, registered }
}

describe('Windows agent updates capability and authorization', () => {
  test('requires commands + agent_update.v1, Windows amd64, management and matching state', async () => {
    const { context, registered } = setupReleaseContext()
    attachSender(context)

    const noCapability = enrollWindows(context, { capabilities: ['commands'] })
    await expectErrorCode(
      () =>
        context.services.agentUpdates.enqueueJob({
          machineId: noCapability.machineId,
          operation: 'update',
          version: '0.9.0',
          actor: 'admin',
        }),
      'agent_update_capability_missing',
    )
    const noCommands = enrollWindows(context, {
      capabilities: [AGENT_UPDATE_CAPABILITY, PLATFORM_WINDOWS_CAPABILITY],
    })
    await expectErrorCode(
      () =>
        context.services.agentUpdates.enqueueJob({
          machineId: noCommands.machineId,
          operation: 'update',
          version: '0.9.0',
          actor: 'admin',
        }),
      'agent_update_capability_missing',
    )
    const linux = enrollMachine(context)
    await expectErrorCode(
      () =>
        context.services.agentUpdates.enqueueJob({
          machineId: linux.machineId,
          operation: 'update',
          version: '0.9.0',
          actor: 'admin',
        }),
      'unsupported_platform',
    )
    const offline = enrollWindows(context, { status: 'offline' })
    await expectErrorCode(
      () =>
        context.services.agentUpdates.enqueueJob({
          machineId: offline.machineId,
          operation: 'update',
          version: '0.9.0',
          actor: 'admin',
        }),
      'agent_offline',
    )
    const unmanaged = enrollWindows(context)
    context.runtime.db
      .update(machines)
      .set({ managementEnabled: false })
      .where(eq(machines.id, unmanaged.machineId))
      .run()
    await expectErrorCode(
      () =>
        context.services.agentUpdates.enqueueJob({
          machineId: unmanaged.machineId,
          operation: 'update',
          version: '0.9.0',
          actor: 'admin',
        }),
      'machine_management_disabled',
    )
    const disabled = enrollWindows(context, { status: 'disabled' })
    await expectErrorCode(
      () =>
        context.services.agentUpdates.enqueueJob({
          machineId: disabled.machineId,
          operation: 'update',
          version: '0.9.0',
          actor: 'admin',
        }),
      'machine_disabled',
    )
    const current = enrollWindows(context, { version: '0.9.0' })
    await expectErrorCode(
      () =>
        context.services.agentUpdates.enqueueJob({
          machineId: current.machineId,
          operation: 'update',
          version: '0.9.0',
          actor: 'admin',
        }),
      'already_current',
    )
    const downgrade = enrollWindows(context)
    await expectErrorCode(
      () =>
        context.services.agentUpdates.enqueueJob({
          machineId: downgrade.machineId,
          operation: 'update',
          version: '0.7.0',
          actor: 'admin',
        }),
      'downgrade_not_allowed',
    )
    await expectErrorCode(
      () =>
        context.services.agentUpdates.enqueueJob({
          machineId: downgrade.machineId,
          operation: 'update',
          version: '9.9.9',
          actor: 'admin',
        }),
      'release_not_found',
    )
    await expectErrorCode(
      () =>
        context.services.agentUpdates.enqueueJob({
          machineId: downgrade.machineId,
          operation: 'rollback',
          actor: 'admin',
        }),
      'rollback_unavailable',
    )

    const machine = enrollWindows(context)
    const job = context.services.agentUpdates.enqueueJob({
      machineId: machine.machineId,
      operation: 'update',
      version: '0.9.0',
      actor: 'admin',
    })
    expect(job.state === 'pending' || job.state === 'downloading').toBe(true)
    expect(job.version).toBe('0.9.0')
    expect(job.previousVersion).toBe('0.8.0')
    expect(job.operation).toBe('update')
    expect(job.platform).toBe('windows')
    expect(job.arch).toBe('amd64')
    expect(job.checksum).toBe(registered.get('0.9.0')?.checksum)
    await waitFor(
      'command dispatch',
      2_000,
      () =>
        context.runtime.db.select().from(agentCommands).where(eq(agentCommands.id, job.id)).get()
          ?.status === 'sent',
    )
    const command = context.runtime.db
      .select()
      .from(agentCommands)
      .where(eq(agentCommands.id, job.id))
      .get()!
    expect(command.kind).toBe('agent_update')
    const parsedPayload = AgentUpdateCommandPayloadSchema.safeParse(command.payload)
    expect(parsedPayload.success).toBe(true)
    expect(Object.keys(command.payload as Record<string, unknown>).sort()).toEqual([
      'arch',
      'checksum',
      'platform',
      'requestId',
      'version',
    ])
    await expectErrorCode(
      () =>
        context.services.agentUpdates.enqueueJob({
          machineId: machine.machineId,
          operation: 'update',
          version: '0.9.0',
          actor: 'admin',
        }),
      'update_in_progress',
    )
    const audit = context.services.audit.list(100).map((event) => event.action)
    expect(audit).toContain('agent.update.queued')
  })

  test('enforces server management/operating mode and demo guards', () => {
    const { context } = setupReleaseContext()
    const machine = enrollWindows(context)
    Object.assign(context.services.config, {
      operatingMode: 'monitoring',
      managementEnabled: true,
    })
    expect(() =>
      context.services.agentUpdates.enqueueJob({
        machineId: machine.machineId,
        operation: 'update',
        version: '0.9.0',
        actor: 'admin',
      }),
    ).toThrow(/managed or provisioning/)
    Object.assign(context.services.config, {
      operatingMode: 'managed',
      managementEnabled: false,
    })
    expect(() =>
      context.services.agentUpdates.enqueueJob({
        machineId: machine.machineId,
        operation: 'update',
        version: '0.9.0',
        actor: 'admin',
      }),
    ).toThrow(/monitoring-only/)
    Object.assign(context.services.config, { managementEnabled: true, demoMode: true })
    expect(() =>
      context.services.agentUpdates.enqueueJob({
        machineId: machine.machineId,
        operation: 'update',
        version: '0.9.0',
        actor: 'admin',
      }),
    ).toThrow(DemoModeError)
    for (const [method, route] of [
      ['POST', '/api/v1/software-updates/agent-updates/jobs'],
      ['POST', '/api/v1/software-updates/agent-updates/rollback'],
      [
        'POST',
        '/api/v1/software-updates/agent-updates/jobs/00000000-0000-4000-8000-000000000000/reconcile',
      ],
    ] as const) {
      expect(demoMutationAllowed(method, route)).toBe(false)
    }
  })

  test('HTTP routes require fresh admin and strict closed payloads', async () => {
    const { context } = setupReleaseContext()
    const machine = enrollWindows(context)
    const appFor = (actor: Auth) =>
      createApp({
        config: { ...context.services.config, dashboardPublic: true },
        services: context.services,
        auth: actor,
        logger: context.services.logger,
      })
    const call = async (auth: Auth, method: string, route: string, body?: unknown) => {
      const response = await appFor(auth).request(route, {
        method,
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const json = (await response.json().catch(() => null)) as {
        error?: { code?: string }
        state?: string
        id?: string
        operation?: string
        version?: string
        [key: string]: unknown
      } | null
      return { status: response.status, code: json?.error?.code ?? null, json }
    }
    const viewer = fakeAuth('viewer')
    const stale = fakeAuth('admin', 25 * 60 * 60 * 1000)
    const fresh = fakeAuth('admin')
    expect(
      (await call(fakeAuth(null), 'GET', '/api/v1/software-updates/agent-updates/jobs')).status,
    ).toBe(401)
    expect(
      (await call(viewer, 'POST', '/api/v1/software-updates/agent-updates/jobs', {})).status,
    ).toBe(403)
    expect((await call(viewer, 'GET', '/api/v1/software-updates/agent-updates/jobs')).status).toBe(
      403,
    )
    const stalePost = await call(stale, 'POST', '/api/v1/software-updates/agent-updates/jobs', {
      machineId: machine.machineId,
      operation: 'update',
      version: '0.9.0',
    })
    expect(stalePost.status).toBe(403)
    expect(stalePost.code).toBe('reauth_required')
    expect((await call(stale, 'GET', '/api/v1/software-updates/agent-updates/jobs')).status).toBe(
      200,
    )
    const extraField = await call(fresh, 'POST', '/api/v1/software-updates/agent-updates/jobs', {
      machineId: machine.machineId,
      operation: 'update',
      version: '0.9.0',
      url: 'https://evil.example/agent.exe',
    })
    expect(extraField.status).toBe(400)
    const missingVersion = await call(
      fresh,
      'POST',
      '/api/v1/software-updates/agent-updates/jobs',
      { machineId: machine.machineId, operation: 'update' },
    )
    expect(missingVersion.status).toBe(400)
    const updateWithRollbackVersion = await call(
      fresh,
      'POST',
      '/api/v1/software-updates/agent-updates/jobs',
      {
        machineId: machine.machineId,
        operation: 'update',
        version: '0.9.0',
        rollbackVersion: '0.8.0',
      },
    )
    expect(updateWithRollbackVersion.status).toBe(400)
    const created = await call(fresh, 'POST', '/api/v1/software-updates/agent-updates/jobs', {
      machineId: machine.machineId,
      operation: 'update',
      version: '0.9.0',
    })
    expect(created.status).toBe(201)
    expect(created.json?.state === 'pending' || created.json?.state === 'downloading').toBe(true)
    const jobRoute = `/api/v1/software-updates/agent-updates/jobs/${created.json?.id}`
    expect((await call(viewer, 'GET', jobRoute)).status).toBe(403)
    expect((await call(fresh, 'GET', jobRoute)).status).toBe(200)
    const reconciled = await call(stale, 'POST', `${jobRoute}/reconcile`)
    expect(reconciled.status).toBe(403)
    expect(reconciled.code).toBe('reauth_required')
    expect((await call(fresh, 'POST', `${jobRoute}/reconcile`)).status).toBe(200)
    // Demo-mode HTTP mutation guard rejects the new privileged routes.
    Object.assign(context.services.config, { demoMode: true })
    const demoCall = await appFor(fresh).request('/api/v1/software-updates/agent-updates/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        machineId: machine.machineId,
        operation: 'update',
        version: '0.9.0',
      }),
    })
    expect(demoCall.status).toBe(403)
    expect(((await demoCall.json()) as { error?: { code?: string } }).error?.code).toBe('demo_mode')
  })

  test('existing machine agent-update route delegates Windows machines to agent_update.v1', async () => {
    const { context, registered } = setupReleaseContext(['0.8.0', '0.9.0'])
    attachSender(context)
    const machine = enrollWindows(context)
    const appFor = (actor: Auth) =>
      createApp({
        config: { ...context.services.config, dashboardPublic: true },
        services: context.services,
        auth: actor,
        logger: context.services.logger,
      })
    const route = `/api/v1/machines/${machine.machineId}/agent-update`
    const fresh = fakeAuth('admin')
    const stale = fakeAuth('admin', 25 * 60 * 60 * 1000)
    const staleResponse = await appFor(stale).request(route, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ releaseId: registered.get('0.9.0')!.id, action: 'agent.update' }),
    })
    expect(staleResponse.status).toBe(403)
    const extraResponse = await appFor(fresh).request(route, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        releaseId: registered.get('0.9.0')!.id,
        action: 'agent.update',
        url: 'https://evil.example/agent.exe',
      }),
    })
    expect(extraResponse.status).toBe(400)
    const reinstallResponse = await appFor(fresh).request(route, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        releaseId: registered.get('0.9.0')!.id,
        action: 'agent.reinstall',
        force: true,
      }),
    })
    expect(reinstallResponse.status).toBe(422)
    expect(((await reinstallResponse.json()) as { error?: { code?: string } }).error?.code).toBe(
      'unsupported_operation',
    )
    const updateResponse = await appFor(fresh).request(route, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        releaseId: registered.get('0.9.0')!.id,
        action: 'agent.update',
        force: false,
        previousReleaseId: null,
      }),
    })
    expect(updateResponse.status).toBe(200)
    const updateJob = (await updateResponse.json()) as {
      id: string
      machineId: string
      operation: string
      version: string
      previousVersion: string
      state: string
      platform: string
      arch: string
    }
    expect(updateJob).toMatchObject({
      machineId: machine.machineId,
      operation: 'update',
      version: '0.9.0',
      previousVersion: '0.8.0',
      platform: 'windows',
      arch: 'amd64',
    })
    expect(['pending', 'downloading']).toContain(updateJob.state)
    await waitFor(
      'route agent_update command sent',
      2_000,
      () =>
        context.runtime.db
          .select()
          .from(agentCommands)
          .where(eq(agentCommands.id, updateJob.id))
          .get()?.status === 'sent',
    )
    // Rollback uses the previousReleaseId target version.
    const currentMachine = enrollWindows(context, { version: '0.9.0' })
    context.runtime.db
      .update(machines)
      .set({ agentPreviousVersion: '0.8.0' })
      .where(eq(machines.id, currentMachine.machineId))
      .run()
    const rollbackResponse = await appFor(fresh).request(
      `/api/v1/machines/${currentMachine.machineId}/agent-update`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          releaseId: registered.get('0.9.0')!.id,
          action: 'agent.rollback',
          force: false,
          previousReleaseId: registered.get('0.8.0')!.id,
        }),
      },
    )
    expect(rollbackResponse.status).toBe(200)
    const rollbackJob = (await rollbackResponse.json()) as {
      operation: string
      version: string
      previousVersion: string
    }
    expect(rollbackJob).toMatchObject({
      operation: 'rollback',
      version: '0.8.0',
      previousVersion: '0.9.0',
    })
    // Windows agents without agent_update.v1 are rejected through the route.
    const blockedMachine = enrollWindows(context, { capabilities: ['commands'] })
    const blockedResponse = await appFor(fresh).request(
      `/api/v1/machines/${blockedMachine.machineId}/agent-update`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          releaseId: registered.get('0.9.0')!.id,
          action: 'agent.update',
        }),
      },
    )
    expect(blockedResponse.status).toBe(422)
    expect(((await blockedResponse.json()) as { error?: { code?: string } }).error?.code).toBe(
      'agent_update_capability_missing',
    )
  })

  test('dispatch validates strict payloads and rejects capability loss before sending', async () => {
    const { context } = setupReleaseContext()
    const sent = attachSender(context)
    const machine = enrollWindows(context)
    const invalidId = context.services.commands.enqueue({
      machineId: machine.machineId,
      kind: 'agent_update',
      payload: {
        requestId: 'command-agent-update',
        version: '0.9.0',
        platform: 'windows',
        arch: 'amd64',
        checksum: 'a'.repeat(64),
        url: 'https://evil.example/agent.exe',
      },
    })
    await context.services.commands.dispatch()
    const invalid = context.runtime.db
      .select()
      .from(agentCommands)
      .where(eq(agentCommands.id, invalidId))
      .get()
    expect(invalid?.status).toBe('failed')
    expect(invalid?.error).toContain('Invalid agent_update payload')
    expect(sent).toHaveLength(0)
    context.runtime.db
      .update(machines)
      .set({ capabilities: ['commands'] })
      .where(eq(machines.id, machine.machineId))
      .run()
    const blocked = context.services.commands.enqueue({
      machineId: machine.machineId,
      kind: 'agent_update',
      payload: {
        requestId: 'command-agent-update',
        version: '0.9.0',
        platform: 'windows',
        arch: 'amd64',
        checksum: 'a'.repeat(64),
      },
    })
    await context.services.commands.dispatch()
    const row = context.runtime.db
      .select()
      .from(agentCommands)
      .where(eq(agentCommands.id, blocked))
      .get()
    expect(row?.status).toBe('failed')
    expect(row?.error).toContain(AGENT_UPDATE_CAPABILITY)
    expect(sent).toHaveLength(0)
  })

  test('dispatch rechecks Windows amd64 and management status before sending', async () => {
    const { context } = setupReleaseContext()
    const sent = attachSender(context)
    const linux = enrollMachine(context)
    context.runtime.db
      .update(machines)
      .set({ capabilities: ['commands', AGENT_UPDATE_CAPABILITY] })
      .where(eq(machines.id, linux.machineId))
      .run()
    const linuxCommand = context.services.commands.enqueue({
      machineId: linux.machineId,
      kind: 'agent_update',
      payload: {
        requestId: 'command-agent-update',
        version: '0.9.0',
        platform: 'windows',
        arch: 'amd64',
        checksum: 'a'.repeat(64),
      },
    })
    await context.services.commands.dispatch()
    const linuxRow = context.runtime.db
      .select()
      .from(agentCommands)
      .where(eq(agentCommands.id, linuxCommand))
      .get()
    expect(linuxRow?.status).toBe('failed')
    expect(linuxRow?.error).toContain('Windows amd64')

    const windows = enrollWindows(context)
    context.runtime.db
      .update(machines)
      .set({ managementEnabled: false })
      .where(eq(machines.id, windows.machineId))
      .run()
    const disabledCommand = context.services.commands.enqueue({
      machineId: windows.machineId,
      kind: 'agent_update',
      payload: {
        requestId: 'command-agent-update',
        version: '0.9.0',
        platform: 'windows',
        arch: 'amd64',
        checksum: 'a'.repeat(64),
      },
    })
    await context.services.commands.dispatch()
    const disabledRow = context.runtime.db
      .select()
      .from(agentCommands)
      .where(eq(agentCommands.id, disabledCommand))
      .get()
    expect(disabledRow?.status).toBe('failed')
    expect(disabledRow?.error).toContain('managed Windows amd64')
    expect(sent).toHaveLength(0)
  })
})

describe('Windows agent update metadata selection and stale reconciliation', () => {
  test('falls back to signed catalog metadata when legacy manifest lacks Windows release', async () => {
    const identity = createTestSigningIdentity()
    const context = contextWith(identity, { releaseCatalogPublicKey: identity.publicKey })
    const bytes = Buffer.from('windows-catalog-agent-0.9.0')
    const registered = registerWindowsRelease(context, identity, '0.9.0', bytes)
    const linuxOnlyEntries = [
      {
        version: '0.9.0',
        platform: 'linux',
        arch: 'amd64',
        checksum: 'b'.repeat(64),
        sizeBytes: 123,
        protocolVersion: 1,
        buildTimestamp: Date.parse('2026-01-01T00:00:00.000Z'),
        notes: 'Linux only legacy manifest',
        channel: 'stable',
        artifactFile: 'monitoring-agent-0.9.0-linux-amd64',
      },
    ]
    mkdirSync(context.services.config.artifactsDir, { recursive: true })
    writeFileSync(
      path.join(context.services.config.artifactsDir, 'manifest.json'),
      JSON.stringify({
        releases: linuxOnlyEntries,
        signature: sign(
          null,
          Buffer.from(JSON.stringify(linuxOnlyEntries)),
          identity.privateKey,
        ).toString('base64'),
      }),
    )
    const catalogPayload = {
      schemaVersion: 1,
      generatedAt: Date.parse('2026-01-01T00:00:00.000Z'),
      releases: [
        {
          component: 'agent',
          version: '0.9.0',
          channel: 'stable',
          releaseId: 'agent-0.9.0-windows-catalog',
          publishedAt: Date.parse('2026-01-01T00:00:00.000Z'),
          sourceRevision: 'abcdef1234567890',
          notes: 'Signed Windows catalog entry',
          platforms: ['windows'],
          architectures: ['amd64'],
          artifacts: [
            {
              id: 'windows-amd64',
              name: 'monitoring-agent-0.9.0-windows-amd64.exe',
              platform: 'windows',
              architecture: 'amd64',
              checksum: registered.checksum,
              sizeBytes: bytes.byteLength,
            },
          ],
          minimumServerVersion: null,
          protocolRange: { minimum: 1, maximum: 1 },
          databaseMigration: null,
          upgradeNotes: null,
          rollbackNotes: null,
        },
      ],
    }
    const catalogText = JSON.stringify({
      schemaVersion: 1,
      payload: catalogPayload,
      signature: sign(
        null,
        Buffer.from(JSON.stringify(catalogPayload)),
        identity.privateKey,
      ).toString('base64'),
    })
    writeFileSync(
      path.join(context.services.config.artifactsDir, 'release-catalog.json'),
      catalogText,
    )
    const sent = attachSender(context)
    const machine = enrollWindows(context)
    const job = context.services.agentUpdates.enqueueJob({
      machineId: machine.machineId,
      operation: 'update',
      version: '0.9.0',
      actor: 'admin',
    })
    expect(job.version).toBe('0.9.0')
    await waitFor(
      'catalog metadata command dispatch',
      2_000,
      () =>
        context.runtime.db.select().from(agentCommands).where(eq(agentCommands.id, job.id)).get()
          ?.status === 'sent',
    )
    expect(sent.length).toBeGreaterThan(0)
    const url = new URL(
      `http://agent.local/api/v1/agent-updates/${encodeURIComponent(job.id)}/metadata`,
    )
    const response = handleAgentUpdateListenerRequest(
      new Request(url, { headers: { authorization: `Bearer ${machine.credential}` } }),
      url,
      {
        config: context.services.config,
        services: context.services,
        logger: context.services.logger,
      },
    )
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(catalogText)
  })

  test('prefers active remote cached catalog over an older local catalog', async () => {
    const identity = createTestSigningIdentity()
    const context = contextWith(identity, { releaseCatalogPublicKey: identity.publicKey })
    const bytes = Buffer.from('windows-remote-catalog-agent-0.9.0')
    const registered = registerWindowsRelease(context, identity, '0.9.0', bytes)
    mkdirSync(context.services.config.artifactsDir, { recursive: true })
    const localPayload = {
      schemaVersion: 1,
      generatedAt: Date.parse('2026-01-01T00:00:00.000Z'),
      releases: [],
    }
    writeFileSync(
      path.join(context.services.config.artifactsDir, 'release-catalog.json'),
      JSON.stringify({
        schemaVersion: 1,
        payload: localPayload,
        signature: sign(
          null,
          Buffer.from(JSON.stringify(localPayload)),
          identity.privateKey,
        ).toString('base64'),
      }),
    )
    const remotePayload = {
      schemaVersion: 1,
      generatedAt: Date.parse('2026-01-02T00:00:00.000Z'),
      releases: [
        {
          component: 'agent',
          version: '0.9.0',
          channel: 'stable',
          releaseId: 'agent-0.9.0-remote-catalog',
          publishedAt: Date.parse('2026-01-02T00:00:00.000Z'),
          sourceRevision: 'abcdef1234567890',
          notes: 'Remote signed catalog entry',
          platforms: ['windows'],
          architectures: ['amd64'],
          artifacts: [
            {
              id: 'windows-amd64',
              name: 'monitoring-agent-0.9.0-windows-amd64.exe',
              platform: 'windows',
              architecture: 'amd64',
              checksum: registered.checksum,
              sizeBytes: bytes.byteLength,
            },
          ],
          minimumServerVersion: null,
          protocolRange: { minimum: 1, maximum: 1 },
          databaseMigration: null,
          upgradeNotes: null,
          rollbackNotes: null,
        },
      ],
    }
    const remoteText = JSON.stringify({
      schemaVersion: 1,
      payload: remotePayload,
      signature: sign(
        null,
        Buffer.from(JSON.stringify(remotePayload)),
        identity.privateKey,
      ).toString('base64'),
    })
    const sourceUrl = 'https://releases.example.test/catalog.json'
    const settings = context.services.softwareUpdates.settings.dto()
    context.services.softwareUpdates.updateSettings(
      {
        expectedVersion: settings.version,
        activeSource: 'http',
        sourceUrl,
        sourceName: 'Remote catalog',
      },
      'admin',
    )
    const sourceId = `http:${createHash('sha256').update(sourceUrl).digest('hex').slice(0, 16)}`
    context.runtime.db
      .insert(releaseCatalogCache)
      .values({ sourceId, catalogJson: remoteText, fetchedAt: Date.now() })
      .run()
    attachSender(context)
    const machine = enrollWindows(context)
    const job = context.services.agentUpdates.enqueueJob({
      machineId: machine.machineId,
      operation: 'update',
      version: '0.9.0',
      actor: 'admin',
    })
    await waitFor(
      'remote catalog update dispatch',
      2_000,
      () =>
        context.runtime.db.select().from(agentCommands).where(eq(agentCommands.id, job.id)).get()
          ?.status === 'sent',
    )
    const url = new URL(
      `http://agent.local/api/v1/agent-updates/${encodeURIComponent(job.id)}/metadata`,
    )
    const response = handleAgentUpdateListenerRequest(
      new Request(url, { headers: { authorization: `Bearer ${machine.credential}` } }),
      url,
      {
        config: context.services.config,
        services: context.services,
        logger: context.services.logger,
      },
    )
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(remoteText)
  })

  test('marks a stale active job failed on explicit reconciliation', async () => {
    const { context } = setupReleaseContext()
    attachSender(context)
    const machine = enrollWindows(context)
    const job = context.services.agentUpdates.enqueueJob({
      machineId: machine.machineId,
      operation: 'update',
      version: '0.9.0',
      actor: 'admin',
    })
    await waitFor(
      'stale candidate dispatch',
      2_000,
      () =>
        context.runtime.db.select().from(agentCommands).where(eq(agentCommands.id, job.id)).get()
          ?.status === 'sent',
    )
    context.services.commands.complete(machine.machineId, job.id, true, { requested: true }, null)
    expect(context.services.agentUpdates.getJob(job.id).state).toBe('verifying')
    context.runtime.db
      .update(agentUpdateJobs)
      .set({ updatedAt: Date.now() - 25 * 60 * 60_000 })
      .where(eq(agentUpdateJobs.id, job.id))
      .run()
    const reconciled = context.services.agentUpdates.reconcileJob(job.id, 'admin')
    expect(reconciled.state).toBe('failed')
    expect(reconciled.detail).toContain('stale')
  })
})

describe('Windows agent update state machine and reconciliation', () => {
  test('tracks states, records transitions/audit and reconciles server confirmation', async () => {
    const { context } = setupReleaseContext()
    const sent = attachSender(context)
    const machine = enrollWindows(context)
    const job = context.services.agentUpdates.enqueueJob({
      machineId: machine.machineId,
      operation: 'update',
      version: '0.9.0',
      actor: 'admin',
    })
    await waitFor(
      'downloading',
      2_000,
      () =>
        context.runtime.db
          .select()
          .from(agentUpdateJobs)
          .where(eq(agentUpdateJobs.id, job.id))
          .get()?.state === 'downloading',
    )
    const commandSent = sent.find((entry) => entry.message.requestId === job.id)
    expect(commandSent?.message).toMatchObject({
      type: 'command',
      command: 'agent_update',
    })
    const completed = context.services.commands.complete(
      machine.machineId,
      job.id,
      true,
      { requested: true, state: 'verifying' },
      null,
    )
    expect(completed).toBe(true)
    expect(context.services.agentUpdates.getJob(job.id).state).toBe('verifying')
    let current = context.services.agentUpdates.handleAnnouncement({
      machineId: machine.machineId,
      agentVersion: '0.8.0',
      report: {
        requestId: job.id,
        state: 'installing',
        version: '0.9.0',
        detail: 'installing verified artifact',
      },
    })
    expect(current?.state).toBe('installing')
    const activeTransitionsBefore = context.services.agentUpdates.transitions(job.id).length
    const activeAuditBefore = context.services.audit.list(500).length
    context.services.agentUpdates.handleAnnouncement({
      machineId: machine.machineId,
      agentVersion: '0.8.0',
      report: {
        requestId: job.id,
        state: 'installing',
        version: '0.9.0',
        detail: 'installing verified artifact',
      },
    })
    expect(context.services.agentUpdates.transitions(job.id).length).toBe(activeTransitionsBefore)
    expect(context.services.audit.list(500).length).toBe(activeAuditBefore)
    current = context.services.agentUpdates.handleAnnouncement({
      machineId: machine.machineId,
      agentVersion: '0.8.0',
      report: {
        requestId: job.id,
        state: 'restarting',
        version: '0.9.0',
      },
    })
    expect(current?.state).toBe('restarting')
    // Agent reconnects with the new version and durable state awaiting confirmation.
    current = context.services.agentUpdates.handleAnnouncement({
      machineId: machine.machineId,
      agentVersion: '0.9.0',
      report: {
        requestId: job.id,
        state: 'awaiting_confirmation',
        version: '0.9.0',
        detail: 'waiting for server confirmation',
      },
    })
    expect(current?.state).toBe('awaiting_confirmation')
    current = context.services.agentUpdates.confirmAgentSession(machine.machineId, '0.9.0')
    expect(current?.state).toBe('completed')
    const transitions = context.services.agentUpdates.transitions(job.id).map((row) => row.state)
    expect(transitions).toEqual([
      'pending',
      'downloading',
      'verifying',
      'installing',
      'restarting',
      'awaiting_confirmation',
      'completed',
    ])
    const auditActions = context.services.audit.list(100).map((event) => event.action)
    expect(auditActions).toContain('agent.update.state_changed')
    expect(auditActions).toContain('agent.update.completed')

    const machineRow = context.runtime.db
      .select()
      .from(machines)
      .where(eq(machines.id, machine.machineId))
      .get()!
    expect(machineRow.agentPreviousVersion).toBe('0.8.0')
    // Replayed/mismatched reports cannot regress a terminal job.
    expect(
      context.services.agentUpdates.handleAnnouncement({
        machineId: machine.machineId,
        agentVersion: '0.9.0',
        report: { requestId: job.id, state: 'failed', version: '0.9.0' },
      })?.state,
    ).toBe('completed')
    // Version-mismatched terminal report is rejected while job is active.
    const secondMachine = enrollWindows(context)
    const secondJob = context.services.agentUpdates.enqueueJob({
      machineId: secondMachine.machineId,
      operation: 'update',
      version: '0.9.0',
      actor: 'admin',
    })
    await waitFor(
      'second dispatch',
      2_000,
      () =>
        context.runtime.db
          .select()
          .from(agentCommands)
          .where(eq(agentCommands.id, secondJob.id))
          .get()?.status === 'sent',
    )
    const mismatchedReport = context.services.agentUpdates.handleAnnouncement({
      machineId: secondMachine.machineId,
      agentVersion: '0.9.0',
      report: {
        requestId: secondJob.id,
        state: 'completed',
        version: '9.9.9',
      },
    })
    expect(mismatchedReport?.state).not.toBe('completed')
    const awaitingConfirmation = context.services.agentUpdates.handleAnnouncement({
      machineId: secondMachine.machineId,
      agentVersion: '0.9.0',
      report: {
        requestId: secondJob.id,
        state: 'awaiting_confirmation',
        version: '0.9.0',
      },
    })
    expect(awaitingConfirmation?.state).toBe('awaiting_confirmation')
    // Without hello_ok delivery the job stays awaiting confirmation.
    expect(context.services.agentUpdates.getJob(secondJob.id).state).toBe('awaiting_confirmation')
    expect(
      context.services.agentUpdates.confirmAgentSession(secondMachine.machineId, '0.9.0')?.state,
    ).toBe('completed')
  })

  test('replayed command rejection does not fail the active job and preserves rollback metadata', async () => {
    const { context } = setupReleaseContext(['0.8.0', '0.9.0'])
    attachSender(context)
    const machine = enrollWindows(context, { version: '0.8.0' })
    const job = context.services.agentUpdates.enqueueJob({
      machineId: machine.machineId,
      operation: 'update',
      version: '0.9.0',
      actor: 'admin',
    })
    await waitFor(
      'initial update dispatch',
      2_000,
      () =>
        context.runtime.db.select().from(agentCommands).where(eq(agentCommands.id, job.id)).get()
          ?.status === 'sent',
    )
    context.services.commands.onDisconnect(machine.machineId)
    context.services.commands.pendingFor(machine.machineId)
    await waitFor(
      'replayed update dispatch',
      2_000,
      () =>
        context.runtime.db.select().from(agentCommands).where(eq(agentCommands.id, job.id)).get()
          ?.status === 'sent',
    )
    expect(
      context.services.commands.complete(
        machine.machineId,
        job.id,
        false,
        null,
        'duplicate update request rejected',
      ),
    ).toBe(true)
    expect(context.services.agentUpdates.getJob(job.id).state).not.toBe('failed')
    expect(context.services.agentUpdates.reconcileJob(job.id, 'admin').state).not.toBe('failed')

    context.services.agentUpdates.handleAnnouncement({
      machineId: machine.machineId,
      agentVersion: '0.8.0',
      report: { requestId: job.id, state: 'installing', version: '0.9.0' },
    })
    context.services.agentUpdates.handleAnnouncement({
      machineId: machine.machineId,
      agentVersion: '0.8.0',
      report: { requestId: job.id, state: 'restarting', version: '0.9.0' },
    })
    const awaiting = context.services.agentUpdates.handleAnnouncement({
      machineId: machine.machineId,
      agentVersion: '0.9.0',
      report: { requestId: job.id, state: 'awaiting_confirmation', version: '0.9.0' },
    })
    expect(awaiting?.state).toBe('awaiting_confirmation')
    expect(
      context.services.agentUpdates.confirmAgentSession(machine.machineId, '0.9.0')?.state,
    ).toBe('completed')
    expect(
      context.runtime.db.select().from(machines).where(eq(machines.id, machine.machineId)).get()
        ?.agentPreviousVersion,
    ).toBe('0.8.0')
  })

  test('auto-confirms the update race when the new agent announces restarting before awaiting_confirmation', async () => {
    const { context } = setupReleaseContext(['0.8.0', '0.9.0'])
    attachSender(context)
    const machine = enrollWindows(context, { version: '0.8.0' })
    const job = context.services.agentUpdates.enqueueJob({
      machineId: machine.machineId,
      operation: 'update',
      version: '0.9.0',
      actor: 'admin',
    })
    await waitFor(
      'race update dispatch',
      2_000,
      () =>
        context.runtime.db.select().from(agentCommands).where(eq(agentCommands.id, job.id)).get()
          ?.status === 'sent',
    )
    context.services.commands.complete(machine.machineId, job.id, true, { requested: true }, null)
    expect(context.services.agentUpdates.getJob(job.id).state).toBe('verifying')
    // Realtime records the announced new version before the helper persists
    // awaiting_confirmation; the announcement still carries restarting.
    context.runtime.db
      .update(machines)
      .set({ agentVersion: '0.9.0', status: 'online' })
      .where(eq(machines.id, machine.machineId))
      .run()
    const announced = context.services.agentUpdates.handleAnnouncement({
      machineId: machine.machineId,
      agentVersion: '0.9.0',
      report: {
        requestId: job.id,
        state: 'restarting',
        version: '0.9.0',
        detail: 'restarting agent service',
      },
    })
    expect(announced?.state).toBe('awaiting_confirmation')
    const transitionsAtAwaiting = context.services.agentUpdates.transitions(job.id).length
    const repeated = context.services.agentUpdates.handleAnnouncement({
      machineId: machine.machineId,
      agentVersion: '0.9.0',
      report: { requestId: job.id, state: 'restarting', version: '0.9.0' },
    })
    expect(repeated?.state).toBe('awaiting_confirmation')
    expect(context.services.agentUpdates.transitions(job.id).length).toBe(transitionsAtAwaiting)
    // hello_ok delivery to the authenticated new agent confirms the job.
    const confirmed = context.services.agentUpdates.confirmAgentSession(machine.machineId, '0.9.0')
    expect(confirmed?.state).toBe('completed')
    expect(
      context.runtime.db.select().from(machines).where(eq(machines.id, machine.machineId)).get()
        ?.agentPreviousVersion,
    ).toBe('0.8.0')
    expect(context.services.agentUpdates.transitions(job.id).map((row) => row.state)).toEqual([
      'pending',
      'downloading',
      'verifying',
      'restarting',
      'awaiting_confirmation',
      'completed',
    ])
    // A delayed awaiting_confirmation/terminal helper report and repeated
    // reconciliation/confirmation are idempotent.
    const transitionsAtCompletion = context.services.agentUpdates.transitions(job.id).length
    const auditAtCompletion = context.services.audit.list(500).length
    expect(
      context.services.agentUpdates.handleAnnouncement({
        machineId: machine.machineId,
        agentVersion: '0.9.0',
        report: {
          requestId: job.id,
          state: 'awaiting_confirmation',
          version: '0.9.0',
          detail: 'waiting for server confirmation',
        },
      })?.state,
    ).toBe('completed')
    expect(
      context.services.agentUpdates.handleAnnouncement({
        machineId: machine.machineId,
        agentVersion: '0.9.0',
        report: { requestId: job.id, state: 'completed', version: '0.9.0' },
      })?.state,
    ).toBe('completed')
    expect(context.services.agentUpdates.reconcileJob(job.id, 'admin').state).toBe('completed')
    expect(context.services.agentUpdates.confirmAgentSession(machine.machineId, '0.9.0')).toBeNull()
    expect(context.services.agentUpdates.transitions(job.id).length).toBe(transitionsAtCompletion)
    expect(context.services.audit.list(500).length).toBe(auditAtCompletion)
    // The terminal job no longer blocks subsequent authorized operations.
    const rollback = context.services.agentUpdates.enqueueJob({
      machineId: machine.machineId,
      operation: 'rollback',
      actor: 'admin',
    })
    expect(rollback.operation).toBe('rollback')
    expect(rollback.version).toBe('0.8.0')
    await waitFor(
      'post-race rollback dispatch',
      2_000,
      () =>
        context.runtime.db
          .select()
          .from(agentCommands)
          .where(eq(agentCommands.id, rollback.id))
          .get()?.status === 'sent',
    )
  })

  test('auto-confirms the rollback race and tolerates delayed/out-of-order helper reports', async () => {
    const { context } = setupReleaseContext(['0.8.0', '0.9.0'])
    attachSender(context)
    const machine = enrollWindows(context, { version: '0.9.0' })
    context.runtime.db
      .update(machines)
      .set({ agentPreviousVersion: '0.8.0' })
      .where(eq(machines.id, machine.machineId))
      .run()
    const job = context.services.agentUpdates.enqueueJob({
      machineId: machine.machineId,
      operation: 'rollback',
      actor: 'admin',
    })
    await waitFor(
      'race rollback dispatch',
      2_000,
      () =>
        context.runtime.db.select().from(agentCommands).where(eq(agentCommands.id, job.id)).get()
          ?.status === 'sent',
    )
    context.services.commands.complete(machine.machineId, job.id, true, { requested: true }, null)
    context.runtime.db
      .update(machines)
      .set({ agentVersion: '0.8.0', status: 'online' })
      .where(eq(machines.id, machine.machineId))
      .run()
    const announced = context.services.agentUpdates.handleAnnouncement({
      machineId: machine.machineId,
      agentVersion: '0.8.0',
      report: {
        requestId: job.id,
        state: 'restarting',
        version: '0.8.0',
        detail: 'restarting agent service',
      },
    })
    expect(announced?.state).toBe('awaiting_confirmation')
    const confirmed = context.services.agentUpdates.confirmAgentSession(machine.machineId, '0.8.0')
    expect(confirmed?.state).toBe('rolled_back')
    expect(
      context.runtime.db.select().from(machines).where(eq(machines.id, machine.machineId)).get()
        ?.agentPreviousVersion,
    ).toBeNull()
    expect(context.services.agentUpdates.transitions(job.id).map((row) => row.state)).toEqual([
      'pending',
      'downloading',
      'verifying',
      'restarting',
      'awaiting_confirmation',
      'rolled_back',
    ])
    const transitionsAtCompletion = context.services.agentUpdates.transitions(job.id).length
    const auditAtCompletion = context.services.audit.list(500).length
    expect(
      context.services.agentUpdates.handleAnnouncement({
        machineId: machine.machineId,
        agentVersion: '0.8.0',
        report: { requestId: job.id, state: 'awaiting_confirmation', version: '0.8.0' },
      })?.state,
    ).toBe('rolled_back')
    expect(
      context.services.agentUpdates.handleAnnouncement({
        machineId: machine.machineId,
        agentVersion: '0.8.0',
        report: { requestId: job.id, state: 'rolled_back', version: '0.8.0' },
      })?.state,
    ).toBe('rolled_back')
    expect(context.services.agentUpdates.reconcileJob(job.id, 'admin').state).toBe('rolled_back')
    expect(context.services.agentUpdates.confirmAgentSession(machine.machineId, '0.8.0')).toBeNull()
    expect(context.services.agentUpdates.transitions(job.id).length).toBe(transitionsAtCompletion)
    expect(context.services.audit.list(500).length).toBe(auditAtCompletion)
  })

  test('retries rollback after immediate post-update busy rejection and completes when accepted', async () => {
    const { context } = setupReleaseContext(['0.8.0', '0.9.0'])
    const sent = attachSender(context)
    const machine = enrollWindows(context, { version: '0.8.0' })

    // Complete an update through the server confirmation handshake.
    const update = context.services.agentUpdates.enqueueJob({
      machineId: machine.machineId,
      operation: 'update',
      version: '0.9.0',
      actor: 'admin',
    })
    await waitFor(
      'pre-rollback update dispatch',
      2_000,
      () =>
        context.runtime.db.select().from(agentCommands).where(eq(agentCommands.id, update.id)).get()
          ?.status === 'sent',
    )
    context.services.commands.complete(
      machine.machineId,
      update.id,
      true,
      { requested: true },
      null,
    )
    context.services.agentUpdates.handleAnnouncement({
      machineId: machine.machineId,
      agentVersion: '0.8.0',
      report: { requestId: update.id, state: 'restarting', version: '0.9.0' },
    })
    context.runtime.db
      .update(machines)
      .set({ agentVersion: '0.9.0', status: 'online' })
      .where(eq(machines.id, machine.machineId))
      .run()
    expect(
      context.services.agentUpdates.confirmAgentSession(machine.machineId, '0.9.0')?.state,
    ).toBe('completed')

    // Queue rollback immediately while the helper/agent still guard the
    // previous request as active.
    const rollback = context.services.agentUpdates.enqueueJob({
      machineId: machine.machineId,
      operation: 'rollback',
      actor: 'admin',
    })
    await waitFor(
      'initial rollback dispatch',
      2_000,
      () =>
        context.runtime.db
          .select()
          .from(agentCommands)
          .where(eq(agentCommands.id, rollback.id))
          .get()?.status === 'sent' &&
        context.services.agentUpdates.getJob(rollback.id).state === 'downloading',
    )
    const initialMessage = sent.find(
      (entry) =>
        entry.machineId === machine.machineId &&
        entry.message.requestId === rollback.id &&
        entry.message.command === 'agent_update',
    )
    expect(initialMessage).toBeDefined()
    const transitionsBeforeReject = context.services.agentUpdates.transitions(rollback.id).length
    const auditBeforeReject = context.services.audit.list(500).length
    expect(
      context.services.commands.complete(
        machine.machineId,
        rollback.id,
        false,
        null,
        'another agent update is already in progress',
      ),
    ).toBe(true)
    expect(context.services.agentUpdates.getJob(rollback.id).state).toBe('downloading')
    expect(context.services.agentUpdates.transitions(rollback.id).length).toBe(
      transitionsBeforeReject,
    )
    expect(context.services.audit.list(500).length).toBe(auditBeforeReject)
    const scheduled = context.runtime.db
      .select()
      .from(agentCommands)
      .where(eq(agentCommands.id, rollback.id))
      .get()
    expect(scheduled?.status).toBe('pending')
    expect(scheduled?.error).toBeNull()
    expect(scheduled?.sentAt).toBeGreaterThan(Date.now() - 50)
    // Reconciliation while a retry is scheduled must not fail or spam new state.
    expect(context.services.agentUpdates.reconcileJob(rollback.id, 'system').state).toBe(
      'downloading',
    )
    expect(context.services.agentUpdates.transitions(rollback.id).length).toBe(
      transitionsBeforeReject,
    )

    // The bounded retry timer re-dispatches the same request identity/payload.
    await waitFor(
      'rollback retry dispatch',
      3_000,
      () =>
        context.runtime.db
          .select()
          .from(agentCommands)
          .where(eq(agentCommands.id, rollback.id))
          .get()?.status === 'sent' &&
        sent.filter(
          (entry) =>
            entry.machineId === machine.machineId &&
            entry.message.requestId === rollback.id &&
            entry.message.command === 'agent_update',
        ).length >= 2,
    )
    const rollbackMessages = sent.filter(
      (entry) =>
        entry.machineId === machine.machineId &&
        entry.message.requestId === rollback.id &&
        entry.message.command === 'agent_update',
    )
    expect(rollbackMessages).toHaveLength(2)
    expect(rollbackMessages[1]?.message.payload).toEqual(rollbackMessages[0]?.message.payload)
    expect(
      context.services.commands.complete(
        machine.machineId,
        rollback.id,
        true,
        { requested: true },
        null,
      ),
    ).toBe(true)
    expect(context.services.agentUpdates.getJob(rollback.id).state).toBe('verifying')
    context.runtime.db
      .update(machines)
      .set({ agentVersion: '0.8.0', status: 'online' })
      .where(eq(machines.id, machine.machineId))
      .run()
    context.services.agentUpdates.handleAnnouncement({
      machineId: machine.machineId,
      agentVersion: '0.8.0',
      report: { requestId: rollback.id, state: 'awaiting_confirmation', version: '0.8.0' },
    })
    expect(
      context.services.agentUpdates.confirmAgentSession(machine.machineId, '0.8.0')?.state,
    ).toBe('rolled_back')
    expect(
      context.runtime.db.select().from(machines).where(eq(machines.id, machine.machineId)).get()
        ?.agentPreviousVersion,
    ).toBeNull()
    expect(context.services.agentUpdates.transitions(rollback.id).map((row) => row.state)).toEqual([
      'pending',
      'downloading',
      'verifying',
      'awaiting_confirmation',
      'rolled_back',
    ])
    context.services.commands.stop()
  })

  test('bounds busy retries with backoff, expires cleanly and cancels retries for terminal jobs', async () => {
    const { context } = setupReleaseContext(['0.8.0', '0.9.0'])
    attachSender(context)
    const machine = enrollWindows(context, { version: '0.8.0' })
    const job = context.services.agentUpdates.enqueueJob({
      machineId: machine.machineId,
      operation: 'update',
      version: '0.9.0',
      actor: 'admin',
    })
    await waitFor(
      'backoff update dispatch',
      2_000,
      () =>
        context.runtime.db.select().from(agentCommands).where(eq(agentCommands.id, job.id)).get()
          ?.status === 'sent' &&
        context.services.agentUpdates.getJob(job.id).state === 'downloading',
    )
    context.services.commands.complete(
      machine.machineId,
      job.id,
      false,
      null,
      'another agent update is already in progress',
    )
    const firstRetry = context.runtime.db
      .select()
      .from(agentCommands)
      .where(eq(agentCommands.id, job.id))
      .get()!
    expect(firstRetry.status).toBe('pending')
    expect(firstRetry.sentAt).not.toBeNull()
    const firstDelay = firstRetry.sentAt! - Date.now()
    const transitionsAtRetry = context.services.agentUpdates.transitions(job.id).length
    const auditAtRetry = context.services.audit.list(500).length
    // Make the scheduled retry due immediately and reject it once more.
    context.runtime.db
      .update(agentCommands)
      .set({ sentAt: Date.now() - 1 })
      .where(eq(agentCommands.id, job.id))
      .run()
    await context.services.commands.dispatch()
    expect(
      context.runtime.db.select().from(agentCommands).where(eq(agentCommands.id, job.id)).get()
        ?.status,
    ).toBe('sent')
    context.services.commands.complete(
      machine.machineId,
      job.id,
      false,
      null,
      'another agent update request is already pending',
    )
    const secondRetry = context.runtime.db
      .select()
      .from(agentCommands)
      .where(eq(agentCommands.id, job.id))
      .get()!
    expect(secondRetry.status).toBe('pending')
    expect(secondRetry.sentAt).not.toBeNull()
    expect(secondRetry.sentAt! - Date.now()).toBeGreaterThan(firstDelay)
    expect(context.services.agentUpdates.getJob(job.id).state).toBe('downloading')
    expect(context.services.agentUpdates.transitions(job.id).length).toBe(transitionsAtRetry)
    expect(context.services.audit.list(500).length).toBe(auditAtRetry)
    // Expiry terminates the pending retry and fails the job cleanly.
    context.runtime.db
      .update(agentCommands)
      .set({ expiresAt: Date.now() - 1 })
      .where(eq(agentCommands.id, job.id))
      .run()
    await context.services.commands.dispatch()
    const expiredJob = context.services.agentUpdates.getJob(job.id)
    expect(expiredJob.state).toBe('failed')
    expect(expiredJob.detail).toContain('deadline')
    expect(
      context.runtime.db.select().from(agentCommands).where(eq(agentCommands.id, job.id)).get()
        ?.status,
    ).toBe('failed')
    // Active lock is released after terminal failure.
    const retryJob = context.services.agentUpdates.enqueueJob({
      machineId: machine.machineId,
      operation: 'update',
      version: '0.9.0',
      actor: 'admin',
    })
    expect(retryJob.state).toBe('pending')

    // A terminal report while a retry is scheduled cancels the pending command.
    const terminalMachine = enrollWindows(context, { version: '0.8.0' })
    const terminalJob = context.services.agentUpdates.enqueueJob({
      machineId: terminalMachine.machineId,
      operation: 'update',
      version: '0.9.0',
      actor: 'admin',
    })
    await waitFor(
      'terminal cleanup dispatch',
      2_000,
      () =>
        context.runtime.db
          .select()
          .from(agentCommands)
          .where(eq(agentCommands.id, terminalJob.id))
          .get()?.status === 'sent' &&
        context.services.agentUpdates.getJob(terminalJob.id).state === 'downloading',
    )
    context.services.commands.complete(
      terminalMachine.machineId,
      terminalJob.id,
      false,
      null,
      'another agent update is already in progress',
    )
    expect(
      context.runtime.db
        .select()
        .from(agentCommands)
        .where(eq(agentCommands.id, terminalJob.id))
        .get()?.status,
    ).toBe('pending')
    context.services.agentUpdates.handleAnnouncement({
      machineId: terminalMachine.machineId,
      agentVersion: '0.8.0',
      report: {
        requestId: terminalJob.id,
        state: 'failed',
        version: '0.9.0',
        detail: 'helper reported terminal failure',
      },
    })
    expect(context.services.agentUpdates.getJob(terminalJob.id).state).toBe('failed')
    expect(
      context.runtime.db
        .select()
        .from(agentCommands)
        .where(eq(agentCommands.id, terminalJob.id))
        .get()?.status,
    ).toBe('cancelled')
    expect(
      context.services.agentUpdates.enqueueJob({
        machineId: terminalMachine.machineId,
        operation: 'update',
        version: '0.9.0',
        actor: 'admin',
      }).state,
    ).toBe('pending')
    context.services.commands.stop()
  })

  test('confirms a target-version hello directly from restarting without an awaiting report', async () => {
    const { context } = setupReleaseContext(['0.8.0', '0.9.0'])
    attachSender(context)
    const machine = enrollWindows(context, { version: '0.8.0' })
    const job = context.services.agentUpdates.enqueueJob({
      machineId: machine.machineId,
      operation: 'update',
      version: '0.9.0',
      actor: 'admin',
    })
    await waitFor(
      'direct confirm dispatch',
      2_000,
      () =>
        context.runtime.db.select().from(agentCommands).where(eq(agentCommands.id, job.id)).get()
          ?.status === 'sent',
    )
    context.services.commands.complete(machine.machineId, job.id, true, { requested: true }, null)
    const restarting = context.services.agentUpdates.handleAnnouncement({
      machineId: machine.machineId,
      agentVersion: '0.8.0',
      report: { requestId: job.id, state: 'restarting', version: '0.9.0' },
    })
    expect(restarting?.state).toBe('restarting')
    const completed = context.services.agentUpdates.confirmAgentSession(machine.machineId, '0.9.0')
    expect(completed?.state).toBe('completed')
    expect(context.services.agentUpdates.transitions(job.id).map((row) => row.state)).toEqual([
      'pending',
      'downloading',
      'verifying',
      'restarting',
      'awaiting_confirmation',
      'completed',
    ])
    expect(
      context.runtime.db.select().from(machines).where(eq(machines.id, machine.machineId)).get()
        ?.agentPreviousVersion,
    ).toBe('0.8.0')
  })

  test('times out unconfirmed jobs, unlocks new work and preserves explicit rollback target', async () => {
    const { context } = setupReleaseContext(['0.8.0', '0.9.0'])
    attachSender(context)
    const updateMachine = enrollWindows(context, { version: '0.8.0' })
    const updateJob = context.services.agentUpdates.enqueueJob({
      machineId: updateMachine.machineId,
      operation: 'update',
      version: '0.9.0',
      actor: 'admin',
    })
    await waitFor(
      'timeout race update dispatch',
      2_000,
      () =>
        context.runtime.db
          .select()
          .from(agentCommands)
          .where(eq(agentCommands.id, updateJob.id))
          .get()?.status === 'sent',
    )
    context.services.commands.complete(
      updateMachine.machineId,
      updateJob.id,
      true,
      { requested: true },
      null,
    )
    const awaiting = context.services.agentUpdates.handleAnnouncement({
      machineId: updateMachine.machineId,
      agentVersion: '0.9.0',
      report: { requestId: updateJob.id, state: 'restarting', version: '0.9.0' },
    })
    expect(awaiting?.state).toBe('awaiting_confirmation')
    expect(context.services.agentUpdates.reconcileJob(updateJob.id, 'system').state).toBe(
      'awaiting_confirmation',
    )
    const timeoutAt = Date.now() + AGENT_UPDATE_CONFIRMATION_TIMEOUT_MS + 1_000
    expect(context.services.agentUpdates.reconcileActive(timeoutAt)).toBe(1)
    const timedOut = context.services.agentUpdates.getJob(updateJob.id)
    expect(timedOut.state).toBe('failed')
    expect(timedOut.detail).toContain('timed out')
    const retriedUpdate = context.services.agentUpdates.enqueueJob({
      machineId: updateMachine.machineId,
      operation: 'update',
      version: '0.9.0',
      actor: 'admin',
    })
    expect(retriedUpdate.state).toBe('pending')
    await waitFor(
      'retried update dispatch',
      2_000,
      () =>
        context.runtime.db
          .select()
          .from(agentCommands)
          .where(eq(agentCommands.id, retriedUpdate.id))
          .get()?.status === 'sent',
    )

    const rollbackMachine = enrollWindows(context, { version: '0.9.0' })
    context.runtime.db
      .update(machines)
      .set({ agentPreviousVersion: '0.8.0' })
      .where(eq(machines.id, rollbackMachine.machineId))
      .run()
    const rollbackJob = context.services.agentUpdates.enqueueJob({
      machineId: rollbackMachine.machineId,
      operation: 'rollback',
      actor: 'admin',
    })
    await waitFor(
      'timeout rollback dispatch',
      2_000,
      () =>
        context.runtime.db
          .select()
          .from(agentCommands)
          .where(eq(agentCommands.id, rollbackJob.id))
          .get()?.status === 'sent',
    )
    context.services.commands.complete(
      rollbackMachine.machineId,
      rollbackJob.id,
      true,
      { requested: true },
      null,
    )
    const rollbackRestarting = context.services.agentUpdates.handleAnnouncement({
      machineId: rollbackMachine.machineId,
      agentVersion: '0.9.0',
      report: { requestId: rollbackJob.id, state: 'restarting', version: '0.8.0' },
    })
    expect(rollbackRestarting?.state).toBe('restarting')
    const rollbackTimedOut = context.services.agentUpdates.reconcileJob(
      rollbackJob.id,
      'system',
      timeoutAt,
    )
    expect(rollbackTimedOut.state).toBe('failed')
    expect(rollbackTimedOut.detail).toContain('timed out')
    expect(
      context.runtime.db
        .select()
        .from(machines)
        .where(eq(machines.id, rollbackMachine.machineId))
        .get()?.agentPreviousVersion,
    ).toBe('0.8.0')
    const retriedRollback = context.services.agentUpdates.enqueueJob({
      machineId: rollbackMachine.machineId,
      operation: 'rollback',
      actor: 'admin',
    })
    expect(retriedRollback.version).toBe('0.8.0')
    await waitFor(
      'retried rollback dispatch',
      2_000,
      () =>
        context.runtime.db
          .select()
          .from(agentCommands)
          .where(eq(agentCommands.id, retriedRollback.id))
          .get()?.status === 'sent',
    )
  })

  test('records rollback baseline when a confirmed new version times out awaiting confirmation', async () => {
    const { context } = setupReleaseContext(['0.8.0', '0.9.0'])
    attachSender(context)
    const machine = enrollWindows(context, { version: '0.8.0' })
    const job = context.services.agentUpdates.enqueueJob({
      machineId: machine.machineId,
      operation: 'update',
      version: '0.9.0',
      actor: 'admin',
    })
    await waitFor(
      'timeout update dispatch',
      2_000,
      () =>
        context.runtime.db.select().from(agentCommands).where(eq(agentCommands.id, job.id)).get()
          ?.status === 'sent',
    )
    context.services.commands.complete(machine.machineId, job.id, true, { requested: true }, null)
    context.services.agentUpdates.handleAnnouncement({
      machineId: machine.machineId,
      agentVersion: '0.8.0',
      report: { requestId: job.id, state: 'installing', version: '0.9.0' },
    })
    context.services.agentUpdates.handleAnnouncement({
      machineId: machine.machineId,
      agentVersion: '0.8.0',
      report: { requestId: job.id, state: 'restarting', version: '0.9.0' },
    })
    context.services.agentUpdates.handleAnnouncement({
      machineId: machine.machineId,
      agentVersion: '0.9.0',
      report: { requestId: job.id, state: 'awaiting_confirmation', version: '0.9.0' },
    })
    context.runtime.db
      .update(machines)
      .set({ agentVersion: '0.9.0', status: 'online' })
      .where(eq(machines.id, machine.machineId))
      .run()
    const failed = context.services.agentUpdates.handleAnnouncement({
      machineId: machine.machineId,
      agentVersion: '0.9.0',
      report: {
        requestId: job.id,
        state: 'failed',
        version: '0.9.0',
        detail: 'Server confirmation timed out; installed version retained',
      },
    })
    expect(failed?.state).toBe('failed')
    expect(
      context.runtime.db.select().from(machines).where(eq(machines.id, machine.machineId)).get()
        ?.agentPreviousVersion,
    ).toBe('0.8.0')
    const rollback = context.services.agentUpdates.enqueueJob({
      machineId: machine.machineId,
      operation: 'rollback',
      actor: 'admin',
    })
    expect(rollback.operation).toBe('rollback')
    expect(rollback.version).toBe('0.8.0')
  })

  test('records rollback baseline when stale or expired failure precedes new-version announcement', async () => {
    const { context } = setupReleaseContext(['0.8.0', '0.9.0'])
    attachSender(context)

    const staleMachine = enrollWindows(context, { version: '0.8.0' })
    const staleJob = context.services.agentUpdates.enqueueJob({
      machineId: staleMachine.machineId,
      operation: 'update',
      version: '0.9.0',
      actor: 'admin',
    })
    await waitFor(
      'stale baseline command',
      2_000,
      () =>
        context.runtime.db
          .select()
          .from(agentCommands)
          .where(eq(agentCommands.id, staleJob.id))
          .get()?.status === 'sent',
    )
    context.services.commands.complete(
      staleMachine.machineId,
      staleJob.id,
      true,
      { requested: true },
      null,
    )
    context.runtime.db
      .update(agentUpdateJobs)
      .set({ updatedAt: Date.now() - 25 * 60 * 60_000 })
      .where(eq(agentUpdateJobs.id, staleJob.id))
      .run()
    expect(context.services.agentUpdates.reconcileJob(staleJob.id, 'admin').state).toBe('failed')
    expect(
      context.runtime.db
        .select()
        .from(machines)
        .where(eq(machines.id, staleMachine.machineId))
        .get()?.agentPreviousVersion,
    ).toBeNull()
    // Realtime records the announced version before the update service runs.
    context.runtime.db
      .update(machines)
      .set({ agentVersion: '0.9.0' })
      .where(eq(machines.id, staleMachine.machineId))
      .run()
    const staleAnnouncement = context.services.agentUpdates.handleAnnouncement({
      machineId: staleMachine.machineId,
      agentVersion: '0.9.0',
      report: {
        requestId: staleJob.id,
        state: 'awaiting_confirmation',
        version: '0.9.0',
      },
    })
    expect(staleAnnouncement?.state).toBe('failed')
    expect(
      context.runtime.db
        .select()
        .from(machines)
        .where(eq(machines.id, staleMachine.machineId))
        .get()?.agentPreviousVersion,
    ).toBe('0.8.0')

    const expiredMachine = enrollWindows(context, { version: '0.8.0' })
    const expiredJob = context.services.agentUpdates.enqueueJob({
      machineId: expiredMachine.machineId,
      operation: 'update',
      version: '0.9.0',
      actor: 'admin',
    })
    await waitFor(
      'expired baseline command',
      2_000,
      () =>
        context.runtime.db
          .select()
          .from(agentCommands)
          .where(eq(agentCommands.id, expiredJob.id))
          .get()?.status === 'sent',
    )
    context.runtime.db
      .update(agentCommands)
      .set({ expiresAt: Date.now() - 1 })
      .where(eq(agentCommands.id, expiredJob.id))
      .run()
    const expired = context.services.agentUpdates.reconcileJob(expiredJob.id, 'admin')
    expect(expired.state).toBe('failed')
    expect(expired.detail).toContain('expired')
    context.runtime.db
      .update(machines)
      .set({ agentVersion: '0.9.0' })
      .where(eq(machines.id, expiredMachine.machineId))
      .run()
    context.services.agentUpdates.handleAnnouncement({
      machineId: expiredMachine.machineId,
      agentVersion: '0.9.0',
      report: null,
    })
    expect(
      context.runtime.db
        .select()
        .from(machines)
        .where(eq(machines.id, expiredMachine.machineId))
        .get()?.agentPreviousVersion,
    ).toBe('0.8.0')

    const preservedMachine = enrollWindows(context, { version: '0.8.0' })
    context.runtime.db
      .update(machines)
      .set({ agentPreviousVersion: '0.8.5' })
      .where(eq(machines.id, preservedMachine.machineId))
      .run()
    const preservedJob = context.services.agentUpdates.enqueueJob({
      machineId: preservedMachine.machineId,
      operation: 'update',
      version: '0.9.0',
      actor: 'admin',
    })
    await waitFor(
      'preserved baseline command',
      2_000,
      () =>
        context.runtime.db
          .select()
          .from(agentCommands)
          .where(eq(agentCommands.id, preservedJob.id))
          .get()?.status === 'sent',
    )
    context.services.commands.complete(
      preservedMachine.machineId,
      preservedJob.id,
      true,
      { requested: true },
      null,
    )
    context.runtime.db
      .update(agentUpdateJobs)
      .set({ updatedAt: Date.now() - 25 * 60 * 60_000 })
      .where(eq(agentUpdateJobs.id, preservedJob.id))
      .run()
    expect(context.services.agentUpdates.reconcileJob(preservedJob.id, 'admin').state).toBe(
      'failed',
    )
    context.runtime.db
      .update(machines)
      .set({ agentVersion: '0.9.0' })
      .where(eq(machines.id, preservedMachine.machineId))
      .run()
    context.services.agentUpdates.handleAnnouncement({
      machineId: preservedMachine.machineId,
      agentVersion: '0.9.0',
      report: null,
    })
    expect(
      context.runtime.db
        .select()
        .from(machines)
        .where(eq(machines.id, preservedMachine.machineId))
        .get()?.agentPreviousVersion,
    ).toBe('0.8.5')
  })

  test('reconciles rollback confirmations and server reconciliation as rolled_back', async () => {
    const { context } = setupReleaseContext(['0.8.0', '0.9.0'])
    attachSender(context)
    const machine = enrollWindows(context, { version: '0.9.0' })
    context.runtime.db
      .update(machines)
      .set({ agentPreviousVersion: '0.8.0' })
      .where(eq(machines.id, machine.machineId))
      .run()
    const job = context.services.agentUpdates.enqueueJob({
      machineId: machine.machineId,
      operation: 'rollback',
      actor: 'admin',
    })
    await waitFor(
      'rollback confirmation flow dispatch',
      2_000,
      () =>
        context.runtime.db.select().from(agentCommands).where(eq(agentCommands.id, job.id)).get()
          ?.status === 'sent',
    )
    // Invalid completed state report for a rollback operation is ignored.
    expect(
      context.services.agentUpdates.handleAnnouncement({
        machineId: machine.machineId,
        agentVersion: '0.8.0',
        report: {
          requestId: job.id,
          state: 'completed',
          version: '0.8.0',
        },
      })?.state,
    ).not.toBe('completed')
    const awaiting = context.services.agentUpdates.handleAnnouncement({
      machineId: machine.machineId,
      agentVersion: '0.8.0',
      report: {
        requestId: job.id,
        state: 'awaiting_confirmation',
        version: '0.8.0',
      },
    })
    expect(awaiting?.state).toBe('awaiting_confirmation')
    const confirmed = context.services.agentUpdates.confirmAgentSession(machine.machineId, '0.8.0')
    expect(confirmed?.state).toBe('rolled_back')
    expect(
      context.runtime.db.select().from(machines).where(eq(machines.id, machine.machineId)).get()
        ?.agentPreviousVersion,
    ).toBeNull()
    expect(context.services.audit.list(200).map((event) => event.action)).toContain(
      'agent.update.rolled_back',
    )

    // Explicit server reconcile also maps a rollback target version to rolled_back.
    const second = enrollWindows(context, { version: '0.9.0' })
    context.runtime.db
      .update(machines)
      .set({ agentPreviousVersion: '0.8.0' })
      .where(eq(machines.id, second.machineId))
      .run()
    const reconcileJob = context.services.agentUpdates.enqueueJob({
      machineId: second.machineId,
      operation: 'rollback',
      actor: 'admin',
    })
    context.runtime.db
      .update(machines)
      .set({ agentVersion: '0.8.0', status: 'online' })
      .where(eq(machines.id, second.machineId))
      .run()
    const reconciled = context.services.agentUpdates.reconcileJob(reconcileJob.id, 'admin')
    expect(reconciled.state).toBe('rolled_back')
    expect(
      context.runtime.db.select().from(machines).where(eq(machines.id, second.machineId)).get()
        ?.agentPreviousVersion,
    ).toBeNull()
  })

  test('handles failed command, terminal rolled_back/failed reports and reconnect reconciliation', async () => {
    const { context } = setupReleaseContext()
    attachSender(context)
    // Failed command marks job failed and audits it.
    const failedMachine = enrollWindows(context)
    const failedJob = context.services.agentUpdates.enqueueJob({
      machineId: failedMachine.machineId,
      operation: 'update',
      version: '0.9.0',
      actor: 'admin',
    })
    await waitFor(
      'failed command sent',
      2_000,
      () =>
        context.runtime.db
          .select()
          .from(agentCommands)
          .where(eq(agentCommands.id, failedJob.id))
          .get()?.status === 'sent',
    )
    context.services.commands.complete(
      failedMachine.machineId,
      failedJob.id,
      false,
      null,
      'signature verification failed (Bearer abc.def.ghi token=supersecret mch_abcdefghijklmnop)',
    )
    expect(context.services.agentUpdates.getJob(failedJob.id).state).toBe('failed')
    expect(context.services.agentUpdates.getJob(failedJob.id).detail).toContain('signature')
    expect(context.services.agentUpdates.getJob(failedJob.id).detail).not.toContain('supersecret')
    expect(context.services.agentUpdates.getJob(failedJob.id).detail).not.toContain(
      'mch_abcdefghijklmnop',
    )
    expect(context.services.audit.list(100).map((event) => event.action)).toContain(
      'agent.update.failed',
    )
    // Reconnect with target version but no durable report moves to awaiting then reconcile completes.
    const reconnectMachine = enrollWindows(context)
    const reconnectJob = context.services.agentUpdates.enqueueJob({
      machineId: reconnectMachine.machineId,
      operation: 'update',
      version: '0.9.0',
      actor: 'admin',
    })
    await waitFor(
      'reconnect command sent',
      2_000,
      () =>
        context.runtime.db
          .select()
          .from(agentCommands)
          .where(eq(agentCommands.id, reconnectJob.id))
          .get()?.status === 'sent',
    )
    const awaiting = context.services.agentUpdates.handleAnnouncement({
      machineId: reconnectMachine.machineId,
      agentVersion: '0.9.0',
      report: null,
    })
    expect(awaiting?.state).toBe('awaiting_confirmation')
    context.runtime.db
      .update(machines)
      .set({ agentVersion: '0.9.0', status: 'online' })
      .where(eq(machines.id, reconnectMachine.machineId))
      .run()
    const reconciled = context.services.agentUpdates.reconcileJob(reconnectJob.id, 'admin')
    expect(reconciled.state).toBe('completed')
    expect(context.services.audit.list(100).map((event) => event.action)).toContain(
      'agent.update.reconciled',
    )
    // Transient outage/old announcement never fails or rolls back an active job.
    const outageMachine = enrollWindows(context)
    const outageJob = context.services.agentUpdates.enqueueJob({
      machineId: outageMachine.machineId,
      operation: 'update',
      version: '0.9.0',
      actor: 'admin',
    })
    await waitFor(
      'outage command sent',
      2_000,
      () =>
        context.runtime.db
          .select()
          .from(agentCommands)
          .where(eq(agentCommands.id, outageJob.id))
          .get()?.status === 'sent',
    )
    for (let index = 0; index < 3; index += 1) {
      context.services.agentUpdates.handleAnnouncement({
        machineId: outageMachine.machineId,
        agentVersion: '0.8.0',
        report: null,
      })
    }
    const outage = context.services.agentUpdates.getJob(outageJob.id)
    expect(['pending', 'downloading', 'verifying']).toContain(outage.state)
    // Expired command is failed by reconciliation.
    context.runtime.db
      .update(agentCommands)
      .set({ expiresAt: Date.now() - 1 })
      .where(eq(agentCommands.id, outageJob.id))
      .run()
    const expired = context.services.agentUpdates.reconcileJob(outageJob.id, 'admin')
    expect(expired.state).toBe('failed')
    expect(expired.detail).toContain('expired')
  })
})

describe('Windows agent rollback operation and download transport', () => {
  test('rollback is a distinct authorized operation and update route rejects downgrades', async () => {
    const { context, registered } = setupReleaseContext(['0.8.0', '0.9.0'])
    attachSender(context)
    const current = enrollWindows(context, { version: '0.9.0' })
    context.runtime.db
      .update(machines)
      .set({ agentPreviousVersion: '0.8.0' })
      .where(eq(machines.id, current.machineId))
      .run()
    await expectErrorCode(
      () =>
        context.services.agentUpdates.enqueueJob({
          machineId: current.machineId,
          operation: 'update',
          version: '0.8.0',
          actor: 'admin',
        }),
      'downgrade_not_allowed',
    )
    const rollbackJob = context.services.agentUpdates.enqueueJob({
      machineId: current.machineId,
      operation: 'rollback',
      actor: 'admin',
    })
    expect(rollbackJob.operation).toBe('rollback')
    expect(rollbackJob.version).toBe('0.8.0')
    expect(rollbackJob.previousVersion).toBe('0.9.0')
    expect(rollbackJob.checksum).toBe(registered.get('0.8.0')?.checksum)
    await waitFor(
      'rollback command sent',
      2_000,
      () =>
        context.runtime.db
          .select()
          .from(agentCommands)
          .where(eq(agentCommands.id, rollbackJob.id))
          .get()?.status === 'sent',
    )
    const command = context.runtime.db
      .select()
      .from(agentCommands)
      .where(eq(agentCommands.id, rollbackJob.id))
      .get()!
    expect(command.payload).toMatchObject({
      requestId: rollbackJob.id,
      version: '0.8.0',
      platform: 'windows',
      arch: 'amd64',
      checksum: registered.get('0.8.0')?.checksum,
      operation: 'rollback',
      rollbackVersion: '0.9.0',
    })
    expect(AgentUpdateCommandPayloadSchema.safeParse(command.payload).success).toBe(true)
    const audit = context.services.audit
      .list(100)
      .find((event) => event.action === 'agent.update.queued')
    expect(audit?.details).toMatchObject({ operation: 'rollback', version: '0.8.0' })
    // Rollback success clears the retained previous version and records rolled_back.
    const rolledBack = context.services.agentUpdates.handleAnnouncement({
      machineId: current.machineId,
      agentVersion: '0.8.0',
      report: {
        requestId: rollbackJob.id,
        state: 'rolled_back',
        version: '0.8.0',
        detail: 'rollback confirmed',
      },
    })
    expect(rolledBack?.state).toBe('rolled_back')
    const row = context.runtime.db
      .select()
      .from(machines)
      .where(eq(machines.id, current.machineId))
      .get()!
    expect(row.agentPreviousVersion).toBeNull()
    // Rollback version mismatch and target mismatch are rejected.
    const mismatch = enrollWindows(context, { version: '0.9.0' })
    context.runtime.db
      .update(machines)
      .set({ agentPreviousVersion: '0.8.0' })
      .where(eq(machines.id, mismatch.machineId))
      .run()
    // Failed rollback report preserves the retained previous version for retry.
    const failedRollbackMachine = enrollWindows(context, { version: '0.9.0' })
    context.runtime.db
      .update(machines)
      .set({ agentPreviousVersion: '0.8.0' })
      .where(eq(machines.id, failedRollbackMachine.machineId))
      .run()
    const failedRollbackJob = context.services.agentUpdates.enqueueJob({
      machineId: failedRollbackMachine.machineId,
      operation: 'rollback',
      actor: 'admin',
    })
    await waitFor(
      'failed rollback command sent',
      2_000,
      () =>
        context.runtime.db
          .select()
          .from(agentCommands)
          .where(eq(agentCommands.id, failedRollbackJob.id))
          .get()?.status === 'sent',
    )
    const failedRollback = context.services.agentUpdates.handleAnnouncement({
      machineId: failedRollbackMachine.machineId,
      agentVersion: '0.9.0',
      report: {
        requestId: failedRollbackJob.id,
        state: 'failed',
        version: '0.8.0',
        detail: 'rollback failed; previous binary restored',
      },
    })
    expect(failedRollback?.state).toBe('failed')
    expect(
      context.runtime.db
        .select()
        .from(machines)
        .where(eq(machines.id, failedRollbackMachine.machineId))
        .get()?.agentPreviousVersion,
    ).toBe('0.8.0')
    await expectErrorCode(
      () =>
        context.services.agentUpdates.enqueueJob({
          machineId: mismatch.machineId,
          operation: 'rollback',
          version: '0.7.0',
          actor: 'admin',
        }),
      'rollback_unavailable',
    )
    await expectErrorCode(
      () =>
        context.services.agentUpdates.enqueueJob({
          machineId: mismatch.machineId,
          operation: 'rollback',
          rollbackVersion: '0.8.0',
          actor: 'admin',
        }),
      'rollback_version_mismatch',
    )
    // Explicit rollback route.
    const app = createApp({
      config: { ...context.services.config, dashboardPublic: true },
      services: context.services,
      auth: fakeAuth('admin'),
      logger: context.services.logger,
    })
    const response = await app.request('/api/v1/software-updates/agent-updates/rollback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ machineId: mismatch.machineId, rollbackVersion: '0.9.0' }),
    })
    expect(response.status).toBe(201)
    const body = (await response.json()) as { operation?: string; version?: string }
    expect(body.operation).toBe('rollback')
    expect(body.version).toBe('0.8.0')
  })

  test('download transport is machine-bound, short-lived, authenticated and immutable', async () => {
    const { context, identity, artifacts, registered } = setupReleaseContext()
    attachSender(context)
    const machine = enrollWindows(context)
    const other = enrollWindows(context)
    const job = context.services.agentUpdates.enqueueJob({
      machineId: machine.machineId,
      operation: 'update',
      version: '0.9.0',
      actor: 'admin',
    })
    await waitFor(
      'download job active',
      2_000,
      () =>
        context.runtime.db.select().from(agentCommands).where(eq(agentCommands.id, job.id)).get()
          ?.status === 'sent',
    )
    const deps = {
      config: context.services.config,
      services: context.services,
      logger: context.services.logger,
    }
    const listener = (
      token: string | null,
      suffix: 'metadata' | 'artifact',
      requestId = job.id,
      demo = false,
    ) => {
      const url = new URL(
        `http://agent.local/api/v1/agent-updates/${encodeURIComponent(requestId)}/${suffix}`,
      )
      const request = new Request(url, {
        method: 'GET',
        headers: token ? { authorization: `Bearer ${token}` } : undefined,
      })
      return handleAgentUpdateListenerRequest(
        request,
        url,
        demo ? { ...deps, config: { ...context.services.config, demoMode: true } } : deps,
      )
    }
    const queryTokenUrl = new URL(
      `http://agent.local/api/v1/agent-updates/${encodeURIComponent(job.id)}/metadata?token=${encodeURIComponent(machine.credential)}`,
    )
    expect(
      handleAgentUpdateListenerRequest(new Request(queryTokenUrl), queryTokenUrl, deps).status,
    ).toBe(401)
    const postUrl = new URL(
      `http://agent.local/api/v1/agent-updates/${encodeURIComponent(job.id)}/metadata`,
    )
    expect(
      handleAgentUpdateListenerRequest(
        new Request(postUrl, {
          method: 'POST',
          headers: { authorization: `Bearer ${machine.credential}` },
        }),
        postUrl,
        deps,
      ).status,
    ).toBe(405)
    expect(listener(null, 'metadata').status).toBe(401)
    expect(listener('mch_invalid', 'metadata').status).toBe(401)
    expect(listener(other.credential, 'metadata').status).toBe(404)
    expect(listener(other.credential, 'artifact').status).toBe(404)
    expect(listener(machine.credential, 'metadata', 'bad-id').status).toBe(404)
    expect(listener(machine.credential, 'metadata', job.id, true).status).toBe(403)
    const metadataResponse = listener(machine.credential, 'metadata')
    expect(metadataResponse.status).toBe(200)
    const metadataText = await metadataResponse.text()
    expect(metadataText).toBe(
      readFileSync(path.join(context.services.config.artifactsDir, 'manifest.json'), 'utf8'),
    )
    expect(new URL(metadataResponse.url || 'http://x').search).toBe('')
    const artifactResponse = listener(machine.credential, 'artifact')
    expect(artifactResponse.status).toBe(200)
    expect(artifactResponse.headers.get('x-checksum-sha256')).toBe(
      registered.get('0.9.0')?.checksum,
    )
    const artifactBytes = Buffer.from(await artifactResponse.arrayBuffer())
    expect(artifactBytes.equals(artifacts.get('0.9.0')!)).toBe(true)
    // Active downloads revalidate global management, operating mode and the
    // current machine row instead of trusting the enqueue-time grant alone.
    const originalConfig = {
      operatingMode: context.services.config.operatingMode,
      managementEnabled: context.services.config.managementEnabled,
    }
    Object.assign(context.services.config, { operatingMode: 'monitoring' })
    let blocked = listener(machine.credential, 'metadata')
    expect(blocked.status).toBe(403)
    expect(((await blocked.json()) as { error?: { code?: string } }).error?.code).toBe(
      'operating_mode_monitoring',
    )
    Object.assign(context.services.config, {
      operatingMode: 'managed',
      managementEnabled: false,
    })
    blocked = listener(machine.credential, 'artifact')
    expect(blocked.status).toBe(403)
    expect(((await blocked.json()) as { error?: { code?: string } }).error?.code).toBe(
      'management_disabled',
    )
    Object.assign(context.services.config, originalConfig)
    context.runtime.db
      .update(machines)
      .set({ managementEnabled: false })
      .where(eq(machines.id, machine.machineId))
      .run()
    blocked = listener(machine.credential, 'metadata')
    expect(blocked.status).toBe(422)
    expect(((await blocked.json()) as { error?: { code?: string } }).error?.code).toBe(
      'machine_management_disabled',
    )
    context.runtime.db
      .update(machines)
      .set({ managementEnabled: true, monitoringEnabled: false })
      .where(eq(machines.id, machine.machineId))
      .run()
    blocked = listener(machine.credential, 'artifact')
    expect(blocked.status).toBe(409)
    expect(((await blocked.json()) as { error?: { code?: string } }).error?.code).toBe(
      'machine_disabled',
    )
    context.runtime.db
      .update(machines)
      .set({ monitoringEnabled: true })
      .where(eq(machines.id, machine.machineId))
      .run()
    // Tampered cached artifact is refused.
    const original = readFileSync(registered.get('0.9.0')!.artifactPath)
    writeFileSync(registered.get('0.9.0')!.artifactPath, Buffer.from('tampered'))
    expect(listener(machine.credential, 'artifact').status).toBe(503)
    writeFileSync(registered.get('0.9.0')!.artifactPath, original)
    // Release identity drift after enqueue is refused even if metadata exists.
    const originalRelease = context.runtime.db
      .select()
      .from(agentReleases)
      .where(eq(agentReleases.id, registered.get('0.9.0')!.id))
      .get()!
    context.runtime.db
      .update(agentReleases)
      .set({ checksum: 'f'.repeat(64) })
      .where(eq(agentReleases.id, originalRelease.id))
      .run()
    const drift = listener(machine.credential, 'metadata')
    expect(drift.status).toBe(409)
    expect(((await drift.json()) as { error?: { code?: string } }).error?.code).toBe(
      'release_identity_mismatch',
    )
    context.runtime.db
      .update(agentReleases)
      .set({ checksum: originalRelease.checksum })
      .where(eq(agentReleases.id, originalRelease.id))
      .run()
    // Missing signed metadata is refused.
    const manifestPath = path.join(context.services.config.artifactsDir, 'manifest.json')
    const manifestOriginal = readFileSync(manifestPath)
    unlinkSync(manifestPath)
    expect(listener(machine.credential, 'metadata').status).toBe(503)
    writeFileSync(manifestPath, manifestOriginal)
    // Expired short-lived grant is refused.
    context.runtime.db
      .update(agentUpdateJobs)
      .set({ downloadExpiresAt: Date.now() - 1 })
      .where(eq(agentUpdateJobs.id, job.id))
      .run()
    const expired = listener(machine.credential, 'metadata')
    expect(expired.status).toBe(409)
    expect(((await expired.json()) as { error?: { code?: string } }).error?.code).toBe(
      'download_grant_expired',
    )
    // Terminal job no longer serves artifacts.
    context.runtime.db
      .update(agentUpdateJobs)
      .set({ state: 'completed', completedAt: Date.now() })
      .where(eq(agentUpdateJobs.id, job.id))
      .run()
    const terminal = listener(machine.credential, 'metadata')
    expect(terminal.status).toBe(409)
    expect(((await terminal.json()) as { error?: { code?: string } }).error?.code).toBe(
      'update_not_active',
    )
    void identity
  })

  test('signed metadata approval fails closed when release identity is missing or tampered', () => {
    const { context, identity } = setupReleaseContext()
    const machine = enrollWindows(context)
    attachSender(context)
    // Manifest is re-signed with different checksum bytes for 0.9.0.
    writeSignedManifest(context, identity, [
      { version: '0.9.0', bytes: Buffer.from('different-release-bytes') },
    ])
    expect(() =>
      context.services.agentUpdates.enqueueJob({
        machineId: machine.machineId,
        operation: 'update',
        version: '0.9.0',
        actor: 'admin',
      }),
    ).toThrow(/Signed release metadata does not contain/)
  })
})

describe('Windows transport selection and apply routing', () => {
  test('Windows agents with capability are eligible without SSH; Linux stays SSH', () => {
    const windowsEligible = resolveDeploymentEligibility({
      operatingMode: 'managed',
      provisioningEnabled: false,
      managementEnabled: true,
      sshConfigured: false,
      online: true,
      activeJobStatus: null,
      artifactReady: true,
      compatible: true,
      demoMode: false,
      platform: 'windows',
      agentUpdateCapable: true,
    })
    expect(windowsEligible).toEqual({ eligible: true, reasons: [] })
    const windowsWithoutCapability = resolveDeploymentEligibility({
      operatingMode: 'managed',
      provisioningEnabled: false,
      managementEnabled: true,
      sshConfigured: false,
      online: true,
      activeJobStatus: null,
      artifactReady: true,
      compatible: true,
      demoMode: false,
      platform: 'windows',
      agentUpdateCapable: false,
    })
    expect(windowsWithoutCapability.eligible).toBe(false)
    expect(windowsWithoutCapability.reasons).toContain('manual_installation_required')
    const linuxWithoutSsh = resolveDeploymentEligibility({
      operatingMode: 'managed',
      provisioningEnabled: false,
      managementEnabled: true,
      sshConfigured: false,
      online: true,
      activeJobStatus: null,
      artifactReady: true,
      compatible: true,
      demoMode: false,
      platform: 'linux',
      agentUpdateCapable: true,
    })
    expect(linuxWithoutSsh.eligible).toBe(false)
    expect(linuxWithoutSsh.reasons).toContain('provisioning_disabled')
    expect(linuxWithoutSsh.reasons).toContain('manual_installation_required')
  })

  test('preview and apply route Windows targets through agent_update jobs without a rollout', async () => {
    const identity = createTestSigningIdentity()
    const context = contextWith(identity, { releaseCatalogPublicKey: identity.publicKey })
    Object.assign(context.services.config, {
      operatingMode: 'managed',
      managementEnabled: true,
      provisioningEnabled: false,
    })
    const bytes = Buffer.from('windows-agent-0.9.0-preview')
    const entry = {
      component: 'agent' as const,
      version: '0.9.0',
      channel: 'stable' as const,
      releaseId: 'agent-0.9.0-windows-test',
      publishedAt: Date.parse('2026-01-01T00:00:00.000Z'),
      sourceRevision: 'abcdef1234567890',
      notes: 'Windows test release',
      platforms: ['windows' as const],
      architectures: ['amd64' as const],
      artifacts: [
        {
          id: 'windows-amd64-0.9.0',
          name: 'monitoring-agent-0.9.0-windows-amd64.exe',
          platform: 'windows' as const,
          architecture: 'amd64' as const,
          checksum: createHash('sha256').update(bytes).digest('hex'),
          sizeBytes: bytes.length,
        },
      ],
      minimumServerVersion: null,
      protocolRange: { minimum: 1, maximum: 1 },
      databaseMigration: null,
      upgradeNotes: null,
      rollbackNotes: 'Rollback with a verified release',
    }
    const repo = MockReleaseRepository.create({
      privateKey: identity.privateKey,
      releases: [entry],
      artifacts: { 'monitoring-agent-0.9.0-windows-amd64.exe': bytes },
    })
    await repo.start()
    cleanup.push(() => repo.stop())
    const machine = enrollWindows(context)
    const settings = context.services.softwareUpdates.settings.dto()
    context.services.softwareUpdates.updateSettings(
      {
        expectedVersion: settings.version,
        activeSource: 'http',
        sourceUrl: repo.catalogUrl(),
        sourceName: 'Mock Windows repo',
      },
      'admin',
    )
    await context.services.softwareUpdates.checkNow({ manual: true, actor: 'admin' })
    const acquired = context.services.softwareUpdates.acquireRelease({
      component: 'agent',
      version: '0.9.0',
      targets: [{ platform: 'windows', architecture: 'amd64' }],
      actor: 'admin',
    })
    const artifactId = acquired.downloads[0]!.id
    await waitFor(
      'windows artifact ready',
      5_000,
      () => context.services.softwareUpdates.cache.get(artifactId)?.status === 'ready',
    )
    const overview = context.services.softwareUpdates.overview()
    const row = overview.agents.rows.find((item) => item.machineId === machine.machineId)!
    expect(row.agentUpdateCapable).toBe(true)
    expect(row.sshConfigured).toBe(false)
    expect(row.deploymentEligible).toBe(true)
    expect(row.deploymentTransport).toBe('agent_update')
    const preview = context.services.softwareUpdates.agentUpdatePreview({
      version: '0.9.0',
      machineIds: [machine.machineId],
    })
    const target = preview.targets.find((item) => item.machineId === machine.machineId)!
    expect(target.deploymentEligible).toBe(true)
    expect(target.deploymentTransport).toBe('agent_update')
    const app = createApp({
      config: { ...context.services.config, dashboardPublic: true },
      services: context.services,
      auth: fakeAuth('admin'),
      logger: context.services.logger,
    })
    const response = await app.request('/api/v1/software-updates/agent-updates/apply', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: '0.9.0',
        machineIds: [machine.machineId],
        previewFingerprint: preview.fingerprint,
        previewExpiresAt: preview.expiresAt,
        stopOnFailure: true,
      }),
    })
    expect(response.status).toBe(201)
    const body = (await response.json()) as {
      rollout?: unknown
      agentUpdateJobs?: Array<{ id: string; machineId: string; operation: string; version: string }>
    }
    expect(body.rollout).toBeNull()
    expect(body.agentUpdateJobs).toHaveLength(1)
    expect(body.agentUpdateJobs?.[0]).toMatchObject({
      machineId: machine.machineId,
      operation: 'update',
      version: '0.9.0',
    })
    expect(
      context.services.agentUpdates.listJobs().some((job) => job.machineId === machine.machineId),
    ).toBe(true)
    // Rollback row status reflects agent_update capability for Windows.
    context.runtime.db
      .update(machines)
      .set({ agentVersion: '0.8.0', agentPreviousVersion: null })
      .where(eq(machines.id, machine.machineId))
      .run()
    // Active update job remains visible in overview rows.
    const activeOverview = context.services.softwareUpdates.overview()
    const activeRow = activeOverview.agents.rows.find(
      (item) => item.machineId === machine.machineId,
    )!
    expect(activeRow.activeJobId).toBe(body.agentUpdateJobs?.[0]?.id)
  })

  test('apply validates every Windows target before creating a rollout or any job', async () => {
    const identity = createTestSigningIdentity()
    const context = contextWith(identity, { releaseCatalogPublicKey: identity.publicKey })
    Object.assign(context.services.config, {
      operatingMode: 'provisioning',
      managementEnabled: true,
      provisioningEnabled: true,
      provisioningAllowedHosts: ['10.10.0.10'],
      demoMode: false,
    })
    const linuxBytes = Buffer.from('linux-agent-0.9.0-mixed-preview')
    const windowsBytes = Buffer.from('windows-agent-0.9.0-mixed-preview')
    const entry = {
      component: 'agent' as const,
      version: '0.9.0',
      channel: 'stable' as const,
      releaseId: 'agent-0.9.0-mixed-test',
      publishedAt: Date.parse('2026-01-01T00:00:00.000Z'),
      sourceRevision: 'abcdef1234567890',
      notes: 'Mixed platform release',
      platforms: ['linux' as const, 'windows' as const],
      architectures: ['amd64' as const],
      artifacts: [
        {
          id: 'linux-amd64-0.9.0',
          name: 'monitoring-agent-0.9.0-linux-amd64',
          platform: 'linux' as const,
          architecture: 'amd64' as const,
          checksum: createHash('sha256').update(linuxBytes).digest('hex'),
          sizeBytes: linuxBytes.length,
        },
        {
          id: 'windows-amd64-0.9.0',
          name: 'monitoring-agent-0.9.0-windows-amd64.exe',
          platform: 'windows' as const,
          architecture: 'amd64' as const,
          checksum: createHash('sha256').update(windowsBytes).digest('hex'),
          sizeBytes: windowsBytes.length,
        },
      ],
      minimumServerVersion: null,
      protocolRange: { minimum: 1, maximum: 1 },
      databaseMigration: null,
      upgradeNotes: null,
      rollbackNotes: 'Rollback with a verified release',
    }
    const repo = MockReleaseRepository.create({
      privateKey: identity.privateKey,
      releases: [entry],
      artifacts: {
        'monitoring-agent-0.9.0-linux-amd64': linuxBytes,
        'monitoring-agent-0.9.0-windows-amd64.exe': windowsBytes,
      },
    })
    await repo.start()
    cleanup.push(() => repo.stop())
    const settings = context.services.softwareUpdates.settings.dto()
    context.services.softwareUpdates.updateSettings(
      {
        expectedVersion: settings.version,
        activeSource: 'http',
        sourceUrl: repo.catalogUrl(),
        sourceName: 'Mixed apply repo',
      },
      'admin',
    )
    await context.services.softwareUpdates.checkNow({ manual: true, actor: 'admin' })
    const acquired = context.services.softwareUpdates.acquireRelease({
      component: 'agent',
      version: '0.9.0',
      targets: [
        { platform: 'linux', architecture: 'amd64' },
        { platform: 'windows', architecture: 'amd64' },
      ],
      actor: 'admin',
    })
    await waitFor(
      'mixed platform artifacts ready',
      5_000,
      () =>
        acquired.downloads.length === 2 &&
        acquired.downloads.every(
          (download) => context.services.softwareUpdates.cache.get(download.id)?.status === 'ready',
        ),
    )
    // Register Windows targets first so Windows appears before Linux in
    // machine rows and mixed-target preview/release ordering.
    const first = enrollWindows(context)
    const second = enrollWindows(context)
    const linux = enrollMachine(context)
    context.runtime.db
      .update(machines)
      .set({
        platform: 'linux',
        os: 'Ubuntu 24.04',
        architecture: 'x86_64',
        agentVersion: '0.8.0',
        protocolVersion: 1,
        status: 'online',
        monitoringEnabled: true,
        managementEnabled: true,
        sshHost: '10.10.0.10',
        sshPort: 22,
        sshUsername: 'deploy',
        sshCredentialRef: 'key',
        sshHostKeyFingerprint: 'SHA256:test',
        passwordlessSudo: true,
      })
      .where(eq(machines.id, linux.machineId))
      .run()
    context.runtime.db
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
    const app = createApp({
      config: { ...context.services.config, dashboardPublic: true },
      services: context.services,
      auth: fakeAuth('admin'),
      logger: context.services.logger,
    })
    const applyWithCanary = async (machineIds: string[], canaryMachineId: string) => {
      const preview = context.services.softwareUpdates.agentUpdatePreview({
        version: '0.9.0',
        machineIds,
      })
      const response = await app.request('/api/v1/software-updates/agent-updates/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          version: '0.9.0',
          machineIds,
          canaryMachineId,
          previewFingerprint: preview.fingerprint,
          previewExpiresAt: preview.expiresAt,
          stopOnFailure: true,
        }),
      })
      return response
    }
    // Windows-only selections have no Linux rollout target for a canary.
    const windowsOnlyCanary = await applyWithCanary([first.machineId], first.machineId)
    expect(windowsOnlyCanary.status).toBe(422)
    expect(
      ((await windowsOnlyCanary.json()) as { error?: { code?: string; message?: string } }).error,
    ).toMatchObject({
      code: 'invalid_canary',
      message: expect.stringContaining('eligible Linux rollout target'),
    })
    // A Windows machine cannot be the rollout canary for mixed targets either.
    const mixedCanary = await applyWithCanary(
      [linux.machineId, first.machineId, second.machineId],
      first.machineId,
    )
    expect(mixedCanary.status).toBe(422)
    expect(((await mixedCanary.json()) as { error?: { code?: string } }).error?.code).toBe(
      'invalid_canary',
    )
    expect(context.runtime.db.select().from(rollouts).all()).toHaveLength(0)
    expect(context.runtime.db.select().from(agentUpdateJobs).all()).toHaveLength(0)
    expect(context.runtime.db.select().from(provisioningJobs).all()).toHaveLength(0)

    // Preview eligibility does not inspect monitoringEnabled; enqueue does.
    // Keeping status online isolates a deterministic second-target failure.
    context.runtime.db
      .update(machines)
      .set({ monitoringEnabled: false })
      .where(eq(machines.id, second.machineId))
      .run()
    const preview = context.services.softwareUpdates.agentUpdatePreview({
      version: '0.9.0',
      machineIds: [linux.machineId, first.machineId, second.machineId],
    })
    expect(preview.targets.map((target) => target.deploymentEligible)).toEqual([true, true, true])
    const response = await app.request('/api/v1/software-updates/agent-updates/apply', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: '0.9.0',
        machineIds: [linux.machineId, first.machineId, second.machineId],
        previewFingerprint: preview.fingerprint,
        previewExpiresAt: preview.expiresAt,
        stopOnFailure: true,
      }),
    })
    expect(response.status).toBe(409)
    expect(((await response.json()) as { error?: { code?: string } }).error?.code).toBe(
      'machine_disabled',
    )
    expect(context.runtime.db.select().from(rollouts).all()).toHaveLength(0)
    expect(context.runtime.db.select().from(provisioningJobs).all()).toHaveLength(0)
    expect(context.runtime.db.select().from(agentUpdateJobs).all()).toHaveLength(0)
    expect(context.runtime.db.select().from(agentCommands).all()).toHaveLength(0)
    const actions = context.services.audit.list(200).map((event) => event.action)
    expect(actions).not.toContain('rollout.create')
    expect(actions).not.toContain('agent.update.queued')
    expect(actions).not.toContain('software_updates.agent_updates.apply')

    context.runtime.db
      .update(machines)
      .set({ monitoringEnabled: true })
      .where(eq(machines.id, second.machineId))
      .run()
    const linuxRelease = context.runtime.db
      .select()
      .from(agentReleases)
      .where(
        and(
          eq(agentReleases.version, '0.9.0'),
          eq(agentReleases.platform, 'linux'),
          eq(agentReleases.arch, 'amd64'),
        ),
      )
      .get()!
    const successPreview = context.services.softwareUpdates.agentUpdatePreview({
      version: '0.9.0',
      machineIds: [first.machineId, second.machineId, linux.machineId],
    })
    const success = await app.request('/api/v1/software-updates/agent-updates/apply', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: '0.9.0',
        machineIds: [first.machineId, second.machineId, linux.machineId],
        canaryMachineId: linux.machineId,
        previewFingerprint: successPreview.fingerprint,
        previewExpiresAt: successPreview.expiresAt,
        stopOnFailure: true,
      }),
    })
    expect(success.status).toBe(201)
    const successBody = (await success.json()) as {
      rollout?: { releaseId?: string | null; releaseVersion?: string | null }
      agentUpdateJobs?: unknown[]
    }
    expect(successBody.rollout?.releaseId).toBe(linuxRelease.id)
    expect(successBody.rollout?.releaseVersion).toBe('0.9.0')
    expect(successBody.agentUpdateJobs).toHaveLength(2)
  })

  test('protects active Windows update target and previous-version artifacts from deletion and retention', async () => {
    const identity = createTestSigningIdentity()
    const context = contextWith(identity, { releaseCatalogPublicKey: identity.publicKey })
    Object.assign(context.services.config, {
      operatingMode: 'managed',
      managementEnabled: true,
      provisioningEnabled: false,
    })
    const makeEntry = (version: string, bytes: Buffer) => ({
      component: 'agent' as const,
      version,
      channel: 'stable' as const,
      releaseId: `agent-${version}-windows-artifact-test`,
      publishedAt: Date.parse('2026-01-01T00:00:00.000Z'),
      sourceRevision: 'abcdef1234567890',
      notes: null,
      platforms: ['windows' as const],
      architectures: ['amd64' as const],
      artifacts: [
        {
          id: `windows-amd64-${version}`,
          name: `monitoring-agent-${version}-windows-amd64.exe`,
          platform: 'windows' as const,
          architecture: 'amd64' as const,
          checksum: createHash('sha256').update(bytes).digest('hex'),
          sizeBytes: bytes.length,
        },
      ],
      minimumServerVersion: null,
      protocolRange: { minimum: 1, maximum: 1 },
      databaseMigration: null,
      upgradeNotes: null,
      rollbackNotes: null,
    })
    const previousBytes = Buffer.from('windows-agent-0.8.0-artifact')
    const targetBytes = Buffer.from('windows-agent-0.9.0-artifact')
    const repo = MockReleaseRepository.create({
      privateKey: identity.privateKey,
      releases: [makeEntry('0.8.0', previousBytes), makeEntry('0.9.0', targetBytes)],
      artifacts: {
        'monitoring-agent-0.8.0-windows-amd64.exe': previousBytes,
        'monitoring-agent-0.9.0-windows-amd64.exe': targetBytes,
      },
    })
    await repo.start()
    cleanup.push(() => repo.stop())
    const settings = context.services.softwareUpdates.settings.dto()
    context.services.softwareUpdates.updateSettings(
      {
        expectedVersion: settings.version,
        activeSource: 'http',
        sourceUrl: repo.catalogUrl(),
        sourceName: 'Artifact protection repo',
      },
      'admin',
    )
    await context.services.softwareUpdates.checkNow({ manual: true, actor: 'admin' })
    const acquiredTarget = context.services.softwareUpdates.acquireRelease({
      component: 'agent',
      version: '0.9.0',
      targets: [{ platform: 'windows', architecture: 'amd64' }],
      actor: 'admin',
    })
    const acquiredPrevious = context.services.softwareUpdates.acquireRelease({
      component: 'agent',
      version: '0.8.0',
      targets: [{ platform: 'windows', architecture: 'amd64' }],
      actor: 'admin',
    })
    await waitFor('protected artifacts ready', 5_000, () =>
      [...acquiredTarget.downloads, ...acquiredPrevious.downloads].every(
        (download) => context.services.softwareUpdates.cache.get(download.id)?.status === 'ready',
      ),
    )
    const targetArtifact = acquiredTarget.downloads[0]!
    const previousArtifact = acquiredPrevious.downloads[0]!
    attachSender(context)
    const machine = enrollWindows(context, { version: '0.8.0' })
    const job = context.services.agentUpdates.enqueueJob({
      machineId: machine.machineId,
      operation: 'update',
      version: '0.9.0',
      actor: 'admin',
    })
    await waitFor(
      'artifact protection dispatch',
      2_000,
      () =>
        context.runtime.db.select().from(agentCommands).where(eq(agentCommands.id, job.id)).get()
          ?.status === 'sent',
    )
    expect(() => context.services.softwareUpdates.cache.remove(targetArtifact.id)).toThrow(
      /active Windows agent update/i,
    )
    expect(() => context.services.softwareUpdates.cache.remove(previousArtifact.id)).toThrow(
      /active Windows agent update/i,
    )
    expect(context.services.softwareUpdates.cache.enforceRetention(0)).toEqual([])
    expect(
      context.services.softwareUpdates.cache.get(targetArtifact.id)?.status,
      'target artifact remains ready',
    ).toBe('ready')
    expect(
      context.services.softwareUpdates.cache.get(previousArtifact.id)?.status,
      'previous artifact remains ready',
    ).toBe('ready')

    context.services.commands.complete(machine.machineId, job.id, false, null, 'agent rejected')
    expect(context.services.agentUpdates.getJob(job.id).state).toBe('failed')
    expect(context.services.softwareUpdates.cache.remove(targetArtifact.id).status).toBe('removed')
    expect(context.services.softwareUpdates.cache.remove(previousArtifact.id).status).toBe(
      'removed',
    )
  })
})

describe('Windows agent update protocol compatibility', () => {
  test('announcement agentUpdate field is optional and non-strict', () => {
    const base = {
      type: 'announce',
      seq: 1,
      protocolVersion: 1,
      agentVersion: '0.8.0',
      machineId: 'machine-0001',
      bootId: 'boot-1',
      sessionId: 'session-0001',
      hostname: 'host',
      startedAt: 1,
      os: { distribution: 'Ubuntu', distributionVersion: '24.04', kernel: '6.8', arch: 'x86_64' },
      hardwareSummary: {
        cpuModel: null,
        physicalCores: null,
        logicalCores: null,
        totalMemoryBytes: null,
      },
      collectors: [],
      interfaces: [],
      capabilities: ['commands'],
    }
    expect(AnnouncementSchema.safeParse(base).success).toBe(true)
    expect(
      AnnouncementSchema.safeParse({
        ...base,
        agentUpdate: {
          requestId: 'update-request-0001',
          state: 'awaiting_confirmation',
          version: '0.9.0',
          detail: 'waiting',
        },
      }).success,
    ).toBe(true)
    // Unknown future fields remain non-strict/additive.
    expect(AnnouncementSchema.safeParse({ ...base, futureField: true }).success).toBe(true)
    expect(
      AnnouncementSchema.safeParse({
        ...base,
        agentUpdate: { requestId: 'short', state: 'x', version: '0.9.0' },
      }).success,
    ).toBe(false)
    const update = {
      requestId: 'update-request-0001',
      version: '0.9.0',
      platform: 'windows',
      arch: 'amd64',
      checksum: 'a'.repeat(64),
    }
    expect(AgentUpdateCommandPayloadSchema.safeParse(update).success).toBe(true)
    expect(
      AgentUpdateCommandPayloadSchema.safeParse({ ...update, rollbackVersion: '0.8.0' }).success,
    ).toBe(false)
    expect(
      AgentUpdateCommandPayloadSchema.safeParse({
        ...update,
        operation: 'rollback',
      }).success,
    ).toBe(false)
    expect(
      AgentUpdateCommandPayloadSchema.safeParse({
        ...update,
        operation: 'rollback',
        rollbackVersion: '0.9.0',
      }).success,
    ).toBe(false)
    expect(
      AgentUpdateCommandPayloadSchema.safeParse({
        ...update,
        operation: 'rollback',
        rollbackVersion: '0.8.0',
      }).success,
    ).toBe(true)
  })

  test('transition table stores durable history', async () => {
    const { context } = setupReleaseContext()
    attachSender(context)
    const machine = enrollWindows(context)
    const job = context.services.agentUpdates.enqueueJob({
      machineId: machine.machineId,
      operation: 'update',
      version: '0.9.0',
      actor: 'admin',
    })
    await waitFor(
      'job dispatched',
      2_000,
      () =>
        context.runtime.db
          .select()
          .from(agentUpdateTransitions)
          .where(eq(agentUpdateTransitions.jobId, job.id))
          .all().length >= 2,
    )
    const states = context.runtime.db
      .select()
      .from(agentUpdateTransitions)
      .where(eq(agentUpdateTransitions.jobId, job.id))
      .all()
      .map((row) => row.state)
    expect(states[0]).toBe('pending')
  })
})
