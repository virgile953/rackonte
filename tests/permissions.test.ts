import { afterEach, describe, expect, test } from 'bun:test'
import type { ActionDefinition } from '@monitoring/provisioning'
import { createApp } from '../apps/server/src/app.ts'
import type { Auth } from '../apps/server/src/auth/config.ts'
import type { AppConfig } from '../apps/server/src/config.ts'
import { createConfig } from '../apps/server/src/config.ts'
import {
  evaluateDemonstrationExecution,
  evaluateMachineOperation,
  evaluateManagementEnabled,
  evaluateProvisioningEnabled,
  evaluateUserAccess,
  FRESH_SESSION_MAX_AGE_MS,
  type MachineOperationMachine,
} from '../apps/server/src/security/permissions.ts'
import { ConfigError } from '../packages/shared/src/env.ts'
import { createTestContext, enrollMachine, type TestContext } from './helpers.ts'

const NOW = 1_800_000_000_000

function config(overrides: Parameters<typeof createConfig>[0] = {}) {
  return createConfig({
    env: 'test',
    isProduction: false,
    appUrl: 'http://127.0.0.1:3000',
    agentPublicUrl: 'ws://127.0.0.1:3001',
    ...overrides,
  })
}

function machine(overrides: Partial<MachineOperationMachine> = {}): MachineOperationMachine {
  return {
    status: 'online',
    managementEnabled: true,
    capabilities: ['commands'],
    sshHost: 'host.example.test',
    sshPort: 22,
    sshUsername: 'monitor',
    sshCredentialRef: 'prod',
    sshHostKeyFingerprint: 'SHA256:test',
    passwordlessSudo: true,
    ...overrides,
  }
}

function action(
  overrides: Partial<Pick<ActionDefinition, 'id' | 'executor' | 'requiredCapabilities'>> = {},
): Pick<ActionDefinition, 'id' | 'executor' | 'requiredCapabilities'> {
  return {
    id: 'service.restart',
    executor: 'ssh',
    requiredCapabilities: [],
    ...overrides,
  }
}

function operationContext(
  overrides: Partial<Parameters<typeof evaluateMachineOperation>[0]['context']> = {},
) {
  return {
    managementEnabled: true,
    provisioningEnabled: true,
    provisioningHostsAllowed: true,
    hostKeyApproved: true,
    authorized: () => true,
    ...overrides,
  }
}

describe('user access policy', () => {
  test('distinguishes anonymous, viewer, administrator and freshness', () => {
    expect(evaluateUserAccess({ role: null, requirement: 'authenticated' })).toMatchObject({
      allowed: false,
      code: 'unauthorized',
      status: 401,
    })
    expect(evaluateUserAccess({ role: 'viewer', requirement: 'authenticated' }).allowed).toBe(true)
    expect(evaluateUserAccess({ role: 'viewer', requirement: 'admin' })).toMatchObject({
      allowed: false,
      code: 'forbidden',
      status: 403,
    })
    expect(
      evaluateUserAccess({
        role: 'admin',
        requirement: 'admin-fresh',
        sessionCreatedAt: NOW - FRESH_SESSION_MAX_AGE_MS + 1,
        now: NOW,
      }).allowed,
    ).toBe(true)
    expect(
      evaluateUserAccess({
        role: 'admin',
        requirement: 'admin-fresh',
        sessionCreatedAt: NOW - FRESH_SESSION_MAX_AGE_MS,
        now: NOW,
      }),
    ).toMatchObject({ allowed: false, code: 'reauth_required', status: 403 })
  })

  test('missing or invalid session creation time fails closed for fresh operations', () => {
    expect(
      evaluateUserAccess({ role: 'admin', requirement: 'admin-fresh', sessionCreatedAt: null }),
    ).toMatchObject({ allowed: false, code: 'reauth_required' })
    expect(
      evaluateUserAccess({
        role: 'admin',
        requirement: 'admin-fresh',
        sessionCreatedAt: 'not-a-date',
      }),
    ).toMatchObject({ allowed: false, code: 'reauth_required' })
  })
})

describe('operating mode policy', () => {
  test('monitoring-only disables management and provisioning', () => {
    const value = config()
    expect(value.operatingMode).toBe('monitoring')
    expect(value.managementEnabled).toBe(false)
    expect(value.provisioningEnabled).toBe(false)
    expect(evaluateManagementEnabled(value)).toMatchObject({
      allowed: false,
      code: 'management_disabled',
      status: 403,
    })
    expect(evaluateProvisioningEnabled(value)).toMatchObject({
      allowed: false,
      code: 'provisioning_disabled',
      status: 403,
    })
  })

  test('managed enables management but not provisioning', () => {
    const value = config({ operatingMode: 'managed' })
    expect(value.managementEnabled).toBe(true)
    expect(value.provisioningEnabled).toBe(false)
    expect(evaluateManagementEnabled(value).allowed).toBe(true)
    expect(evaluateProvisioningEnabled(value).allowed).toBe(false)
  })

  test('provisioning enables both management and provisioning', () => {
    const value = config({ operatingMode: 'provisioning' })
    expect(value.managementEnabled).toBe(true)
    expect(value.provisioningEnabled).toBe(true)
    expect(evaluateProvisioningEnabled(value).allowed).toBe(true)
  })

  test('legacy provisioning flag maps to provisioning mode', () => {
    const value = config({ provisioningEnabled: true })
    expect(value.operatingMode).toBe('provisioning')
    expect(value.managementEnabled).toBe(true)
    expect(value.provisioningEnabled).toBe(true)
  })

  test('environment operating mode supports legacy compatibility and rejects conflicts', () => {
    const previousMode = Bun.env.OPERATING_MODE
    const previousProvisioning = Bun.env.PROVISIONING_ENABLED
    try {
      delete Bun.env.OPERATING_MODE
      Bun.env.PROVISIONING_ENABLED = 'true'
      expect(config().operatingMode).toBe('provisioning')

      Bun.env.OPERATING_MODE = 'managed'
      expect(() => config()).toThrow(ConfigError)

      Bun.env.OPERATING_MODE = 'invalid'
      delete Bun.env.PROVISIONING_ENABLED
      expect(() => config()).toThrow(/OPERATING_MODE/)

      Bun.env.OPERATING_MODE = 'managed'
      expect(config().operatingMode).toBe('managed')
    } finally {
      if (previousMode === undefined) delete Bun.env.OPERATING_MODE
      else Bun.env.OPERATING_MODE = previousMode
      if (previousProvisioning === undefined) delete Bun.env.PROVISIONING_ENABLED
      else Bun.env.PROVISIONING_ENABLED = previousProvisioning
    }
  })

  test('production does not trust development Vite origins by default', () => {
    const saved = {
      nodeEnv: Bun.env.NODE_ENV,
      appUrl: Bun.env.APP_URL,
    }
    try {
      Bun.env.NODE_ENV = 'production'
      Bun.env.APP_URL = 'https://monitor.example.test'
      const value = config({ env: 'production', isProduction: true })
      expect(value.trustedOrigins).toContain('https://monitor.example.test')
      expect(value.trustedOrigins).not.toContain('http://localhost:5173')
      expect(value.trustedOrigins).not.toContain('http://127.0.0.1:5173')
    } finally {
      if (saved.nodeEnv === undefined) delete Bun.env.NODE_ENV
      else Bun.env.NODE_ENV = saved.nodeEnv
      if (saved.appUrl === undefined) delete Bun.env.APP_URL
      else Bun.env.APP_URL = saved.appUrl
    }
  })

  test('demonstration mode blocks every external operation', () => {
    const demo = { demoMode: true }
    for (const operation of [
      'agent-command',
      'connectivity-probe',
      'enrollment',
      'machine-operation',
      'notification-delivery',
      'provisioning',
      'speedtest',
      'synthetic-monitor',
      'wake-on-lan',
    ] as const) {
      expect(evaluateDemonstrationExecution(demo, operation)).toMatchObject({
        allowed: false,
        code: 'demo_mode',
        status: 403,
      })
    }
    expect(evaluateDemonstrationExecution({ demoMode: false }, 'speedtest').allowed).toBe(true)
  })
})

describe('machine operation permission evaluation', () => {
  test('monitoring-only denies every operation before availability checks', () => {
    expect(
      evaluateMachineOperation({
        machine: machine({ status: 'offline' }),
        action: action(),
        context: operationContext({ managementEnabled: false }),
      }),
    ).toMatchObject({ allowed: false, code: 'management_disabled', status: 403 })
  })

  test('agent actions check connectivity and capabilities separately', () => {
    const agentAction = action({ id: 'agent.latency_refresh', executor: 'agent' })
    expect(
      evaluateMachineOperation({
        machine: machine({ status: 'offline' }),
        action: agentAction,
        context: operationContext(),
      }),
    ).toMatchObject({ allowed: false, code: 'agent_offline', status: 422 })
    expect(
      evaluateMachineOperation({
        machine: machine({ capabilities: [] }),
        action: agentAction,
        context: operationContext(),
      }),
    ).toMatchObject({ allowed: false, code: 'agent_capability_missing', status: 422 })
    expect(
      evaluateMachineOperation({
        machine: machine({ status: 'degraded', capabilities: ['commands'] }),
        action: agentAction,
        context: operationContext(),
      }).allowed,
    ).toBe(true)
  })

  test('Windows agent actions require per-machine remote management; Linux stays capability-only', () => {
    const agentAction = action({ id: 'agent.refresh_inventory', executor: 'agent' })
    expect(
      evaluateMachineOperation({
        machine: machine({
          platform: 'windows',
          managementEnabled: false,
          status: 'online',
          capabilities: ['commands'],
        }),
        action: agentAction,
        context: operationContext(),
      }),
    ).toMatchObject({
      allowed: false,
      code: 'machine_management_disabled',
      category: 'configuration',
      status: 422,
    })
    expect(
      evaluateMachineOperation({
        machine: machine({
          platform: 'windows',
          managementEnabled: true,
          status: 'online',
          capabilities: ['commands'],
        }),
        action: agentAction,
        context: operationContext(),
      }).allowed,
    ).toBe(true)
    expect(
      evaluateMachineOperation({
        machine: machine({
          platform: 'linux',
          managementEnabled: false,
          status: 'online',
          capabilities: ['commands'],
        }),
        action: agentAction,
        context: operationContext(),
      }).allowed,
    ).toBe(true)
  })

  test('SSH actions require machine configuration, trust and allowlists', () => {
    expect(
      evaluateMachineOperation({
        machine: machine({ managementEnabled: false }),
        action: action(),
        context: operationContext(),
      }),
    ).toMatchObject({ allowed: false, code: 'machine_management_disabled', status: 422 })
    expect(
      evaluateMachineOperation({
        machine: machine({ sshHost: null }),
        action: action(),
        context: operationContext(),
      }),
    ).toMatchObject({ allowed: false, code: 'ssh_management_incomplete' })
    expect(
      evaluateMachineOperation({
        machine: machine(),
        action: action(),
        context: operationContext({ hostKeyApproved: false }),
      }),
    ).toMatchObject({ allowed: false, code: 'host_key_not_approved' })
    expect(
      evaluateMachineOperation({
        machine: machine(),
        action: action(),
        context: operationContext({ provisioningHostsAllowed: false }),
      }),
    ).toMatchObject({ allowed: false, code: 'host_not_allowed' })
    expect(
      evaluateMachineOperation({
        machine: machine(),
        action: action(),
        context: operationContext({ authorized: () => false }),
      }),
    ).toMatchObject({ allowed: false, code: 'target_not_authorized', status: 403 })
    expect(
      evaluateMachineOperation({
        machine: machine(),
        action: action({ id: 'backup.run' }),
        context: operationContext({ authorized: () => false }),
      }),
    ).toMatchObject({ allowed: false, code: 'target_not_authorized' })
    expect(
      evaluateMachineOperation({
        machine: machine(),
        action: action({ id: 'container.restart' }),
        context: operationContext({ targetAuthorized: () => false }),
      }),
    ).toMatchObject({ allowed: false, code: 'target_not_authorized' })
    expect(
      evaluateMachineOperation({
        machine: machine({ passwordlessSudo: false }),
        action: action({ requiredCapabilities: ['sudo'] }),
        context: operationContext(),
      }),
    ).toMatchObject({ allowed: false, code: 'sudo_unavailable', status: 422 })
    expect(
      evaluateMachineOperation({
        machine: machine(),
        action: action({ requiredCapabilities: ['sudo'] }),
        context: operationContext(),
      }).allowed,
    ).toBe(true)
  })
})

type Role = 'admin' | 'viewer' | null

function fakeAuth(role: Role): Auth {
  return {
    api: {
      getSession: async () =>
        role
          ? {
              user: { id: `user-${role}`, name: role, email: `${role}@example.test`, role },
              session: {
                id: `session-${role}`,
                userId: `user-${role}`,
                createdAt: new Date(),
                updatedAt: new Date(),
                expiresAt: new Date(Date.now() + 3_600_000),
                token: 'token',
              },
            }
          : null,
    },
    handler: async () => new Response(null, { status: 404 }),
  } as unknown as Auth
}

describe('operating mode HTTP enforcement', () => {
  let context: TestContext

  afterEach(() => {
    context.close()
  })

  function makeApp(role: Role, configOverrides: Partial<AppConfig> = {}) {
    const value = { ...context.services.config, dashboardPublic: true, ...configOverrides }
    return createApp({
      config: value,
      services: context.services,
      auth: fakeAuth(role),
      logger: context.services.logger,
    })
  }

  async function call(
    app: ReturnType<typeof createApp>,
    method: string,
    path: string,
    body?: unknown,
  ) {
    const response = await app.request(path, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const parsed = (await response.json().catch(() => ({}))) as {
      error?: { code?: string }
      [key: string]: unknown
    }
    return { status: response.status, body: parsed }
  }

  test('monitoring-only rejects management configuration and operations without side effects', async () => {
    context = createTestContext()
    const enrolled = enrollMachine(context)
    const admin = makeApp('admin')
    const before = context.runtime.sqlite
      .query('select management_enabled, ssh_host from machines where id = ?')
      .get(enrolled.machineId)

    const patch = await call(admin, 'PATCH', `/api/v1/machines/${enrolled.machineId}/management`, {
      enabled: true,
      host: 'host.example.test',
      username: 'monitor',
      credentialRef: 'test',
    })
    expect(patch.status).toBe(403)
    expect(patch.body.error?.code).toBe('management_disabled')

    const actionResponse = await call(
      admin,
      'POST',
      `/api/v1/machines/${enrolled.machineId}/actions`,
      { actionId: 'agent.refresh_inventory', params: {} },
    )
    expect(actionResponse.status).toBe(403)
    expect(actionResponse.body.error?.code).toBe('management_disabled')

    const after = context.runtime.sqlite
      .query('select management_enabled, ssh_host from machines where id = ?')
      .get(enrolled.machineId)
    expect(after).toEqual(before)
    const jobs = context.runtime.sqlite
      .query('select count(*) as count from provisioning_jobs')
      .get() as { count: number }
    expect(jobs.count).toBe(0)
  })

  test('monitoring-only rejects provisioning without creating a machine or job', async () => {
    context = createTestContext()
    const admin = makeApp('admin')
    const beforeMachines = (
      context.runtime.sqlite.query('select count(*) as count from machines').get() as {
        count: number
      }
    ).count
    const response = await call(admin, 'POST', '/api/v1/provisioning/jobs', {
      displayName: 'new-host',
      host: 'host.example.test',
      port: 22,
      username: 'monitor',
      credentialRef: 'test',
      hostKeyFingerprint: 'SHA256:test',
    })
    expect(response.status).toBe(403)
    expect(response.body.error?.code).toBe('provisioning_disabled')
    const afterMachines = (
      context.runtime.sqlite.query('select count(*) as count from machines').get() as {
        count: number
      }
    ).count
    expect(afterMachines).toBe(beforeMachines)
    const jobs = (
      context.runtime.sqlite.query('select count(*) as count from provisioning_jobs').get() as {
        count: number
      }
    ).count
    expect(jobs).toBe(0)
  })

  test('system mode reports derived capabilities accurately', async () => {
    context = createTestContext()
    const admin = makeApp('admin')
    const response = await call(admin, 'GET', '/api/v1/system/mode')
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      operatingMode: 'monitoring',
      managementEnabled: false,
      provisioningEnabled: false,
      features: {
        telemetry: true,
        alerts: true,
        remoteOperations: false,
        sshManagement: false,
        provisioning: false,
        agentUpdates: false,
      },
    })

    context.close()
    context = createTestContext({ operatingMode: 'managed' })
    const managed = await call(makeApp('admin'), 'GET', '/api/v1/system/mode')
    expect(managed.status).toBe(200)
    expect(managed.body).toMatchObject({
      operatingMode: 'managed',
      managementEnabled: true,
      provisioningEnabled: false,
      features: {
        remoteOperations: true,
        sshManagement: true,
        provisioning: false,
        agentUpdates: true,
      },
    })
  })
})
