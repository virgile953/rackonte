import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createApp } from '../apps/server/src/app.ts'
import type { Auth } from '../apps/server/src/auth/config.ts'
import { createTestContext, type TestContext } from './helpers.ts'
import { AGENT_LISTENER_ROUTES, ROUTE_POLICIES, type RoutePolicy } from './route-policy.ts'

type Role = 'admin' | 'viewer' | null

interface Actor {
  role: Role
  ageMs?: number
}

const HOUR_MS = 60 * 60 * 1000
const ANONYMOUS: Actor = { role: null }
const VIEWER: Actor = { role: 'viewer' }
const ADMIN: Actor = { role: 'admin' }
const STALE_ADMIN: Actor = { role: 'admin', ageMs: 25 * HOUR_MS }
const FRESH_ADMIN: Actor = { role: 'admin', ageMs: 0 }

function fakeAuth(actor: Actor): Auth {
  const session = actor.role
    ? {
        user: {
          id: `user-${actor.role}`,
          name: actor.role,
          email: `${actor.role}@example.com`,
          role: actor.role,
        },
        session: {
          id: `session-${actor.role}`,
          userId: `user-${actor.role}`,
          createdAt: new Date(Date.now() - (actor.ageMs ?? 0)),
          updatedAt: new Date(Date.now() - (actor.ageMs ?? 0)),
          expiresAt: new Date(Date.now() + 3_600_000),
          token: 'token',
        },
      }
    : null
  return {
    api: {
      getSession: async () => session,
      signOut: async () => Response.json({ success: true }),
    },
    handler: async () => Response.json({ handler: 'better-auth' }),
  } as unknown as Auth
}

const FAKE_ID = '00000000-0000-4000-8000-000000000000'

/** Replace path parameters with values that resolve to a missing resource. */
function concretePath(path: string): string {
  return path
    .replace(/:id/g, FAKE_ID)
    .replace(/:machineId/g, FAKE_ID)
    .replace(/:testId/g, FAKE_ID)
    .replace(/:serverId/g, FAKE_ID)
    .replace(/:authorizationId/g, FAKE_ID)
    .replace(/:name/g, 'missing-service')
    .replace(/:action/g, 'start')
    .replace(/:section/g, 'missing-section')
    .replace(/:revision/g, '999999')
}

interface Probe {
  method: string
  path: string
  body?: unknown
}

function probeFor(key: string): Probe {
  const [method = 'GET', path = '/'] = key.split(' ')
  if (method === 'GET' || method === 'HEAD') return { method, path }
  if (path === '/api/v1/auth/logout') return { method, path }
  if (path === '/api/v1/backups') return { method, path }
  if (path === '/api/v1/latency/refresh') return { method, path }
  if (path === '/api/v1/speedtest/servers/reset') return { method, path }
  if (path === '/api/v1/speedtest/servers/restore-builtins') return { method, path }
  if (path === '/api/v1/agents/enroll') {
    return {
      method,
      path,
      body: {
        token: 'enr_this-token-is-deliberately-invalid',
        hostname: 'test-host',
        os: 'Linux',
        arch: 'amd64',
        agentVersion: '0.0.0',
        protocolVersion: 1,
      },
    }
  }
  return { method, path: concretePath(path), body: {} }
}

interface Result {
  status: number
  code: string | null
}

let context: TestContext
let apps: Map<Actor, ReturnType<typeof createApp>>

async function call(actor: Actor, probe: Probe): Promise<Result> {
  const app = apps.get(actor)
  if (!app) throw new Error('test app not initialised')
  const response = await app.request(probe.path, {
    method: probe.method,
    headers: probe.body === undefined ? undefined : { 'content-type': 'application/json' },
    body: probe.body === undefined ? undefined : JSON.stringify(probe.body),
  })
  const body = (await response.json().catch(() => null)) as {
    error?: { code?: string }
  } | null
  return { status: response.status, code: body?.error?.code ?? null }
}

beforeAll(() => {
  // Exercise route authorization independently of the default monitoring-only
  // operating mode so configuration denials do not mask middleware behavior.
  context = createTestContext({ operatingMode: 'provisioning' })
  const config = {
    ...context.services.config,
    dashboardPublic: true,
    mcp: {
      ...context.services.config.mcp,
      enabled: true,
      apiToken: 'test-mcp-api-token-1234567890',
      tokenRole: 'admin' as const,
    },
  }
  apps = new Map(
    [ANONYMOUS, VIEWER, ADMIN, STALE_ADMIN, FRESH_ADMIN].map((actor) => [
      actor,
      createApp({
        config,
        services: context.services,
        auth: fakeAuth(actor),
        logger: context.services.logger,
      }),
    ]),
  )
})

afterAll(() => {
  context.close()
})

function registeredRoutes(): string[] {
  const app = apps.get(ANONYMOUS)
  if (!app) throw new Error('test app not initialised')
  return [
    ...new Set(
      app.routes
        .map((route) => `${route.method} ${route.path}`)
        .filter((route) => !route.startsWith('ALL ')),
    ),
  ].sort()
}

function routesWithPolicy(policy: RoutePolicy): Probe[] {
  return Object.entries(ROUTE_POLICIES)
    .filter(([, value]) => value === policy)
    .map(([key]) => probeFor(key))
}

describe('HTTP route inventory', () => {
  test('every registered route has an explicit authorization policy', () => {
    const registered = registeredRoutes()
    const classified = Object.keys(ROUTE_POLICIES).sort()
    const unclassified = registered.filter((route) => !classified.includes(route))
    const stale = classified.filter((route) => !registered.includes(route))
    expect({ unclassified, stale }).toEqual({ unclassified: [], stale: [] })
    expect(registered.length).toBe(183)
  })

  test('agent listener surface is documented explicitly', () => {
    expect(AGENT_LISTENER_ROUTES.length).toBe(8)
    expect(AGENT_LISTENER_ROUTES).toContain('GET /ws/agent')
    expect(AGENT_LISTENER_ROUTES).toContain('POST /api/v1/agents/enroll')
    expect(AGENT_LISTENER_ROUTES).toContain('GET /api/v1/agent-updates/:requestId/metadata')
    expect(AGENT_LISTENER_ROUTES).toContain('GET /api/v1/agent-updates/:requestId/artifact')
  })

  test('static registry routes win over parameter routes', () => {
    const app = apps.get(ANONYMOUS)
    if (!app) throw new Error('test app not initialised')
    const registered = app.routes.map((route) => `${route.method} ${route.path}`)
    const match = registered.indexOf('PATCH /api/v1/speedtest/servers/reorder')
    const param = registered.indexOf('PATCH /api/v1/speedtest/servers/:serverId')
    expect(match).toBeGreaterThanOrEqual(0)
    expect(param).toBeGreaterThanOrEqual(0)
    // Hono's RegExpRouter prefers the static segment, but the module comment
    // requires the static route to be registered first as well.
    expect(match).toBeLessThan(param)
  })
})

describe('HTTP authorization matrix', () => {
  test('public endpoints never require a dashboard session', async () => {
    const publicRoutes = Object.entries(ROUTE_POLICIES)
      .filter(([, policy]) => policy === 'public' || policy === 'upgrade-only')
      .map(([key]) => probeFor(key))
    for (const probe of publicRoutes) {
      const result = await call(ANONYMOUS, probe)
      if (probe.path === '/ws/dashboard') {
        expect({ path: probe.path, status: result.status, code: result.code }).toEqual({
          path: probe.path,
          status: 426,
          code: 'upgrade_required',
        })
      } else {
        expect({ path: probe.path, status: result.status }).not.toEqual({
          path: probe.path,
          status: 401,
        })
      }
    }
  })

  test('enrollment-token endpoints reject missing or invalid credentials', async () => {
    for (const probe of routesWithPolicy('enrollment-token')) {
      const anonymous = await call(ANONYMOUS, probe)
      const viewer = await call(VIEWER, probe)
      // The credential is the token, not the dashboard session.
      expect(anonymous.status).toBeGreaterThanOrEqual(400)
      expect(anonymous.status).toBeLessThan(500)
      expect(viewer.status).toBe(anonymous.status)
    }
    expect(await call(ANONYMOUS, { method: 'GET', path: '/api/v1/agents/download' })).toEqual({
      status: 401,
      code: 'invalid_token',
    })
    expect(await call(ANONYMOUS, { method: 'GET', path: '/install.sh' })).toEqual({
      status: 401,
      code: 'invalid_token',
    })
    const windowsInstaller = await call(ANONYMOUS, { method: 'GET', path: '/install.ps1' })
    expect(windowsInstaller.status).toBe(200)
  })

  test('MCP bearer endpoints reject anonymous callers', async () => {
    for (const probe of routesWithPolicy('mcp-bearer')) {
      const anonymous = await call(ANONYMOUS, probe)
      expect({ path: probe.path, status: anonymous.status, code: anonymous.code }).toEqual({
        path: probe.path,
        status: 401,
        code: 'unauthorized',
      })
    }
  })

  test('MCP OAuth protocol endpoints are served without dashboard sessions', async () => {
    for (const probe of routesWithPolicy('mcp-oauth')) {
      const anonymous = await call(ANONYMOUS, probe)
      expect({ path: probe.path, serverError: anonymous.status >= 500 }).toEqual({
        path: probe.path,
        serverError: false,
      })
    }
  })

  test('better-auth handler stays reachable without a dashboard session', async () => {
    for (const probe of routesWithPolicy('auth-handler')) {
      const result = await call(ANONYMOUS, probe)
      expect(result.status).toBe(200)
    }
  })

  test('authenticated reads reject anonymous callers and serve viewers', async () => {
    for (const probe of routesWithPolicy('authenticated')) {
      const anonymous = await call(ANONYMOUS, probe)
      expect({ path: probe.path, status: anonymous.status }).toEqual({
        path: probe.path,
        status: 401,
      })
      expect(anonymous.code).toBe('unauthorized')
      const viewer = await call(VIEWER, probe)
      expect({
        path: probe.path,
        forbidden: viewer.status === 401 || viewer.status === 403,
      }).toEqual({ path: probe.path, forbidden: false })
    }
  })

  test('administrator routes reject viewers', async () => {
    for (const probe of routesWithPolicy('admin')) {
      const anonymous = await call(ANONYMOUS, probe)
      expect({ path: probe.path, status: anonymous.status }).toEqual({
        path: probe.path,
        status: 401,
      })
      const viewer = await call(VIEWER, probe)
      expect({ path: probe.path, status: viewer.status, code: viewer.code }).toEqual({
        path: probe.path,
        status: 403,
        code: 'forbidden',
      })
      const admin = await call(ADMIN, probe)
      expect({
        path: probe.path,
        denied: admin.status === 401 || admin.status === 403 || admin.status === 500,
      }).toEqual({ path: probe.path, denied: false })
    }
  })

  test('fresh-session routes reject stale administrators', async () => {
    for (const probe of routesWithPolicy('admin-fresh')) {
      const anonymous = await call(ANONYMOUS, probe)
      expect({ path: probe.path, status: anonymous.status }).toEqual({
        path: probe.path,
        status: 401,
      })
      const viewer = await call(VIEWER, probe)
      expect({ path: probe.path, status: viewer.status }).toEqual({
        path: probe.path,
        status: 403,
      })
      const stale = await call(STALE_ADMIN, probe)
      expect({ path: probe.path, status: stale.status, code: stale.code }).toEqual({
        path: probe.path,
        status: 403,
        code: 'reauth_required',
      })
      const fresh = await call(FRESH_ADMIN, probe)
      expect({
        path: probe.path,
        denied: fresh.status === 401 || fresh.status === 403 || fresh.status === 500,
      }).toEqual({ path: probe.path, denied: false })
    }
  })

  test('stale administrators keep access to non-fresh administrator routes', async () => {
    for (const probe of routesWithPolicy('admin')) {
      const stale = await call(STALE_ADMIN, probe)
      expect({
        path: probe.path,
        status: stale.status,
        denied: stale.status === 401 || stale.status === 403,
      }).toEqual({ path: probe.path, status: stale.status, denied: false })
    }
  })
})
