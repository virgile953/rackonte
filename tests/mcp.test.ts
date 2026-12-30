import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { createApp } from '../apps/server/src/app.ts'
import type { Auth } from '../apps/server/src/auth/config.ts'
import type { AppConfig, McpConfig } from '../apps/server/src/config.ts'
import { createConfig } from '../apps/server/src/config.ts'
import { McpOAuthService } from '../apps/server/src/services/mcp/oauth.ts'
import {
  availabilityEvents,
  machineInventory,
  machines,
  networkInterfaces,
  services as servicesTable,
  user,
} from '../packages/database/src/index.ts'
import { createTestContext, enrollMachine, snapshot, type TestContext } from './helpers.ts'

const API_TOKEN = 'test-mcp-api-token-0123456789'
const TEST_MCP: McpConfig = { enabled: true, apiToken: API_TOKEN, tokenRole: 'admin' }

function fakeAuthFor(
  sessionUser: {
    id: string
    name: string
    email: string
    role: string
    twoFactorEnabled?: boolean
  } | null,
): Auth {
  return {
    api: {
      getSession: async () =>
        sessionUser
          ? {
              user: {
                ...sessionUser,
                twoFactorEnabled: sessionUser.twoFactorEnabled ?? false,
              },
              session: {
                id: 'session-oauth',
                userId: sessionUser.id,
                createdAt: new Date(),
                updatedAt: new Date(),
                expiresAt: new Date(Date.now() + 3_600_000),
                token: 'session-token',
              },
            }
          : null,
    },
    handler: async () => new Response(null, { status: 404 }),
  } as unknown as Auth
}

function testConfig(context: TestContext, overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    ...context.services.config,
    dashboardPublic: true,
    ...overrides,
  }
}

function mcpPost(
  app: ReturnType<typeof createApp>,
  payload: unknown,
  token: string | null = API_TOKEN,
) {
  return app.request('/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(payload),
  })
}

async function callTool(
  app: ReturnType<typeof createApp>,
  name: string,
  args: Record<string, unknown> = {},
  token: string | null = API_TOKEN,
) {
  const response = await mcpPost(
    app,
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    token,
  )
  expect(response.status).toBe(200)
  const body = (await response.json()) as {
    result?: { content?: Array<{ text?: string }>; isError?: boolean; structuredContent?: unknown }
    error?: unknown
  }
  const structured = body.result?.structuredContent as
    | { error?: { code?: string; message?: string }; [key: string]: unknown }
    | undefined
  return { body, structured, isError: Boolean(body.result?.isError) }
}

describe('MCP configuration', () => {
  test('is disabled by default and validates token settings', () => {
    const base = createConfig({
      env: 'test',
      isProduction: false,
      appUrl: 'http://127.0.0.1:3000',
      agentPublicUrl: 'ws://127.0.0.1:3001',
    })
    expect(base.mcp).toEqual({ enabled: false, apiToken: undefined, tokenRole: 'admin' })
    expect(() =>
      createConfig({
        env: 'test',
        isProduction: false,
        appUrl: 'http://127.0.0.1:3000',
        agentPublicUrl: 'ws://127.0.0.1:3001',
        mcp: { enabled: true, apiToken: 'short', tokenRole: 'admin' },
      }),
    ).toThrow(/MCP_API_TOKEN/)
    expect(() =>
      createConfig({
        env: 'test',
        isProduction: false,
        appUrl: 'http://127.0.0.1:3000',
        agentPublicUrl: 'ws://127.0.0.1:3001',
        mcp: { enabled: true, tokenRole: 'owner' as never },
      }),
    ).toThrow(/MCP_TOKEN_ROLE/)
  })
})

describe('MCP server', () => {
  let context: TestContext | undefined
  afterEach(() => {
    context?.close()
    context = undefined
  })

  function setup(
    overrides: Partial<AppConfig> = {},
    mcp: McpConfig = TEST_MCP,
    auth: Auth = fakeAuthFor(null),
  ) {
    context = createTestContext({ mcp, operatingMode: 'provisioning', ...overrides })
    const app = createApp({
      config: testConfig(context, { mcp, ...overrides }),
      services: context.services,
      auth,
      logger: context.services.logger,
    })
    return { context, app }
  }

  test('advertises OAuth protected-resource metadata and rejects unauthenticated requests', async () => {
    const { context: ctx, app } = setup()
    const base = ctx.services.config.appUrl.replace(/\/+$/, '')
    const unauth = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })
    expect(unauth.status).toBe(401)
    expect(unauth.headers.get('www-authenticate')).toContain('oauth-protected-resource')

    const metadata = await app.request('/.well-known/oauth-protected-resource')
    expect(metadata.status).toBe(200)
    expect(await metadata.json()).toMatchObject({
      resource: `${base}/mcp`,
      authorization_servers: [base],
      scopes_supported: ['mcp'],
    })
    const pathMetadata = await app.request('/.well-known/oauth-protected-resource/mcp')
    expect(pathMetadata.status).toBe(200)
    const asMetadata = await app.request('/.well-known/oauth-authorization-server')
    expect(asMetadata.status).toBe(200)
    expect(await asMetadata.json()).toMatchObject({
      issuer: base,
      authorization_endpoint: `${base}/api/mcp/oauth/authorize`,
      token_endpoint: `${base}/api/mcp/oauth/token`,
      registration_endpoint: `${base}/api/mcp/oauth/register`,
      code_challenge_methods_supported: ['S256'],
    })
  })

  test('returns disabled responses when MCP is turned off', async () => {
    const { app } = setup({}, { enabled: false, tokenRole: 'admin' })
    expect((await app.request('/mcp')).status).toBe(404)
    expect((await app.request('/.well-known/oauth-protected-resource')).status).toBe(404)
  })

  test('handles initialize, ping, tool listing and batches', async () => {
    const { app } = setup()
    const init = await mcpPost(app, {
      jsonrpc: '2.0',
      id: 'init-1',
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      },
    })
    expect(init.status).toBe(200)
    const initBody = (await init.json()) as {
      result: {
        protocolVersion: string
        capabilities: { tools: unknown }
        serverInfo: { name: string }
      }
    }
    expect(initBody.result.protocolVersion).toBe('2025-06-18')
    expect(initBody.result.capabilities.tools).toBeDefined()
    expect(initBody.result.serverInfo.name).toBe('rackonte')

    const initialized = await mcpPost(app, { jsonrpc: '2.0', method: 'notifications/initialized' })
    expect(initialized.status).toBe(202)

    const ping = await mcpPost(app, { jsonrpc: '2.0', id: 2, method: 'ping' })
    expect(await ping.json()).toEqual({ jsonrpc: '2.0', id: 2, result: {} })

    const list = await mcpPost(app, { jsonrpc: '2.0', id: 3, method: 'tools/list' })
    const listBody = (await list.json()) as { result: { tools: Array<{ name: string }> } }
    const names = listBody.result.tools.map((tool) => tool.name)
    for (const expected of [
      'list_machines',
      'get_machine_details',
      'get_logs',
      'create_enrollment_token',
      'list_backups',
      'create_backup',
      'refresh_latency_probes',
      'get_machine_usage',
    ]) {
      expect(names).toContain(expected)
    }

    const batch = await mcpPost(app, [
      { jsonrpc: '2.0', id: 10, method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 11, method: 'ping' },
    ])
    expect(batch.status).toBe(200)
    const batchBody = (await batch.json()) as Array<{ id: number }>
    expect(batchBody.map((entry) => entry.id)).toEqual([10, 11])
  })

  test('lists machines, returns details/inventory and logs', async () => {
    const { context: ctx, app } = setup()
    const enrolled = enrollMachine(ctx)
    const now = Date.now()
    ctx.services.db
      .insert(machineInventory)
      .values({
        machineId: enrolled.machineId,
        collectedAt: now,
        hardware: { cpuModel: 'Test CPU', totalMemoryBytes: 16_000_000_000 },
        system: { hostname: 'test-host', distribution: 'Ubuntu', distributionVersion: '24.04' },
      })
      .run()
    ctx.services.db
      .insert(networkInterfaces)
      .values({
        machineId: enrolled.machineId,
        name: 'eth0',
        classification: 'ethernet',
        addresses: ['192.0.2.10'],
        mac: 'aa:bb:cc:dd:ee:ff',
        mtu: 1500,
        monitored: true,
      })
      .run()
    ctx.services.db
      .insert(servicesTable)
      .values({
        machineId: enrolled.machineId,
        name: 'ssh.service',
        description: 'OpenSSH server',
        activeState: 'active',
        subState: 'running',
      })
      .run()
    ctx.services.db
      .insert(availabilityEvents)
      .values({
        machineId: enrolled.machineId,
        type: 'status_changed',
        fromStatus: 'offline',
        toStatus: 'online',
        at: now,
        details: { reason: 'heartbeat' },
      })
      .run()
    ctx.services.audit.log({ type: 'system', id: 'test' }, 'test.event', {
      type: 'machine',
      id: enrolled.machineId,
    })

    const list = await callTool(app, 'list_machines', { search: 'test-host' })
    expect(list.isError).toBe(false)
    const machineList = list.structured as { count: number; machines: Array<{ id: string }> }
    expect(machineList.count).toBe(1)
    expect(machineList.machines[0]?.id).toBe(enrolled.machineId)

    const details = await callTool(app, 'get_machine_details', { machine: 'test-host' })
    expect(details.isError).toBe(false)
    const detail = details.structured as {
      id: string
      inventory: { hardware: { cpuModel: string } }
      interfaces: Array<{ name: string }>
      services: Array<{ name: string }>
      recentEvents: Array<{ type: string }>
    }
    expect(detail.id).toBe(enrolled.machineId)
    expect(detail.inventory.hardware.cpuModel).toBe('Test CPU')
    expect(detail.interfaces.map((iface) => iface.name)).toContain('eth0')
    expect(detail.services.map((service) => service.name)).toContain('ssh.service')
    expect(detail.recentEvents.some((event) => event.type === 'status_changed')).toBe(true)

    const eventsLogs = await callTool(app, 'get_logs', { machine: enrolled.machineId })
    expect(eventsLogs.isError).toBe(false)
    expect(eventsLogs.structured?.events).toHaveLength(1)
    expect(eventsLogs.structured?.operations).toEqual([])

    const auditLogs = await callTool(app, 'get_logs', { scope: 'audit', action: 'test.event' })
    expect(auditLogs.isError).toBe(false)
    const audit = auditLogs.structured?.audit as Array<{ action: string; actorId: string }>
    expect(audit.some((entry) => entry.action === 'test.event')).toBe(true)
  })

  test('creates enrollment tokens and enforces viewer permissions', async () => {
    const { context: ctx, app } = setup()
    const created = await callTool(app, 'create_enrollment_token', {
      label: 'mcp-new-machine',
      ttlSeconds: 600,
      autoApprove: true,
    })
    expect(created.isError).toBe(false)
    const token = created.structured as {
      id: string
      token: string
      installCommand: string
      autoApprove: boolean
      kind: string
    }
    expect(token.token.startsWith('enr_')).toBe(true)
    expect(token.autoApprove).toBe(true)
    expect(token.installCommand).toContain('/install.sh?token=')
    const listed = ctx.services.enrollment.listTokens()
    expect(listed.some((entry) => entry.id === token.id && entry.label === 'mcp-new-machine')).toBe(
      true,
    )

    const viewerApp = createApp({
      config: testConfig(ctx, {
        mcp: { enabled: true, apiToken: API_TOKEN, tokenRole: 'viewer' },
      }),
      services: ctx.services,
      auth: fakeAuthFor(null),
      logger: ctx.services.logger,
    })
    const denied = await callTool(viewerApp, 'create_enrollment_token', { label: 'nope' })
    expect(denied.isError).toBe(true)
    expect(denied.structured?.error?.code).toBe('forbidden')
    const read = await callTool(viewerApp, 'list_machines')
    expect(read.isError).toBe(false)
  })

  test('lists backups and starts a verified backup', async () => {
    const { app } = setup()
    const empty = await callTool(app, 'list_backups')
    expect((empty.structured as { backups: unknown[] }).backups).toHaveLength(0)
    const created = await callTool(app, 'create_backup', { wait: true })
    expect(created.isError).toBe(false)
    const backup = (created.structured as { backup: { status: string; checksum: string } }).backup
    expect(backup.status).toBe('verified')
    expect(backup.checksum).toHaveLength(64)
    const listed = await callTool(app, 'list_backups')
    expect((listed.structured as { backups: unknown[] }).backups).toHaveLength(1)
  })

  test('starts a background backup and exposes its pending state', async () => {
    const { context: ctx, app } = setup()
    const started = await callTool(app, 'create_backup')
    expect(started.isError).toBe(false)
    expect((started.structured as { backup: { status: string } }).backup.status).toBe('pending')
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const latest = ctx.services.backups.list(1)[0]
      if (latest && latest.status !== 'pending') break
      await Bun.sleep(25)
    }
    expect(ctx.services.backups.list(1)[0]?.status).toBe('verified')
  })

  test('returns current usage and averages over the requested windows', async () => {
    const { context: ctx, app } = setup()
    const enrolled = enrollMachine(ctx)
    const now = Date.now()
    const samples = [
      { ageMs: 1 * 60_000, cpu: 50 },
      { ageMs: 10 * 60_000, cpu: 10 },
      { ageMs: 20 * 60_000, cpu: 20 },
      { ageMs: 45 * 60_000, cpu: 30 },
    ]
    for (const [index, sample] of samples.entries()) {
      const base = snapshot()
      const result = ctx.services.telemetry.ingest(
        {
          machineId: enrolled.machineId,
          bootId: 'boot-1',
          sessionId: 'session-1',
          receivedAt: now,
          currentSessionId: null,
        },
        index + 1,
        now - sample.ageMs,
        {
          ...base,
          cpu: { ...base.cpu, usagePct: sample.cpu },
          memory: {
            ...base.memory,
            usedBytes: sample.cpu * 100_000_000,
          },
        },
      )
      expect(result.accepted).toBe(true)
    }
    const usage = await callTool(app, 'get_machine_usage', { machine: enrolled.machineId })
    expect(usage.isError).toBe(false)
    const result = usage.structured as {
      current: { cpu: { pct: number }; memory: { pct: number } }
      windows: Record<
        string,
        { sampleCount: number; cpuPct: { avg: number | null }; memory: { pctAvg: number | null } }
      >
    }
    expect(result.current.cpu.pct).toBe(50)
    expect(result.current.memory.pct).toBeGreaterThan(0)
    expect(result.windows.last_5m?.sampleCount).toBe(1)
    expect(result.windows.last_5m?.cpuPct.avg).toBe(50)
    expect(result.windows.last_30m?.sampleCount).toBe(3)
    expect(result.windows.last_30m?.cpuPct.avg).toBeCloseTo(26.67, 1)
    expect(result.windows.last_1h?.sampleCount).toBe(4)
    expect(result.windows.last_1h?.cpuPct.avg).toBe(27.5)
    expect(result.windows.last_6h?.sampleCount).toBe(4)
  })

  test('refreshes latency probes for an online agent machine', async () => {
    const { context: ctx, app } = setup()
    const enrolled = enrollMachine(ctx)
    ctx.services.db
      .update(machines)
      .set({
        status: 'online',
        capabilities: ['agent', 'commands'],
        lastSeenAt: Date.now(),
        lastHeartbeatAt: Date.now(),
      })
      .where(eq(machines.id, enrolled.machineId))
      .run()
    const refreshed = await callTool(app, 'refresh_latency_probes', {
      machine: enrolled.machineId,
    })
    expect(refreshed.isError).toBe(false)
    const result = refreshed.structured as { job: { action?: string; id: string } }
    expect(result.job.action).toBe('agent.latency_refresh')
    expect(result.job.id).toBeTruthy()
  })

  test('runs the ChatGPT-style OAuth flow with PKCE, refresh and revocation', async () => {
    const now = Date.now()
    context = createTestContext({
      mcp: { enabled: true, tokenRole: 'admin' },
      operatingMode: 'provisioning',
    })
    const adminId = 'oauth-admin-user'
    const viewerId = 'oauth-viewer-user'
    context.runtime.db
      .insert(user)
      .values([
        {
          id: adminId,
          name: 'Admin',
          email: 'admin@example.test',
          emailVerified: true,
          role: 'admin',
          twoFactorEnabled: false,
          banned: false,
          createdAt: new Date(now),
          updatedAt: new Date(now),
        },
        {
          id: viewerId,
          name: 'Viewer',
          email: 'viewer@example.test',
          emailVerified: true,
          role: 'viewer',
          twoFactorEnabled: false,
          banned: false,
          createdAt: new Date(now),
          updatedAt: new Date(now),
        },
      ])
      .run()
    const auth = fakeAuthFor({
      id: adminId,
      name: 'Admin',
      email: 'admin@example.test',
      role: 'admin',
    })
    const app = createApp({
      config: testConfig(context),
      services: context.services,
      auth,
      logger: context.services.logger,
    })

    const registration = await app.request('/api/mcp/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'ChatGPT test client',
        redirect_uris: ['https://chatgpt.com/connector/oauth/callback'],
        token_endpoint_auth_method: 'none',
      }),
    })
    expect(registration.status).toBe(201)
    const client = (await registration.json()) as {
      client_id: string
      client_secret?: string
      redirect_uris: string[]
    }
    expect(client.client_id).toBeTruthy()
    expect(client.client_secret).toBeUndefined()
    expect(client.redirect_uris).toEqual(['https://chatgpt.com/connector/oauth/callback'])

    const verifier = 'a'.repeat(64)
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const authorizeParams = new URLSearchParams({
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: client.redirect_uris[0]!,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'oauth-state',
      scope: 'mcp',
    })
    const consent = await app.request(`/api/mcp/oauth/authorize?${authorizeParams.toString()}`)
    expect(consent.status).toBe(200)
    const consentHtml = await consent.text()
    expect(consentHtml).toContain('Allow access')
    expect(consentHtml).toContain(client.client_id)

    const approveBody = new URLSearchParams(authorizeParams)
    approveBody.set('decision', 'approve')
    const approved = await app.request('/api/mcp/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: approveBody.toString(),
    })
    expect(approved.status).toBe(302)
    const location = new URL(approved.headers.get('location') ?? '')
    expect(`${location.origin}${location.pathname}`).toBe(client.redirect_uris[0])
    expect(location.searchParams.get('state')).toBe('oauth-state')
    const code = location.searchParams.get('code')
    expect(code).toBeTruthy()

    const tokenResponse = await app.request('/api/mcp/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code!,
        redirect_uri: client.redirect_uris[0]!,
        client_id: client.client_id,
        code_verifier: verifier,
      }).toString(),
    })
    expect(tokenResponse.status).toBe(200)
    const tokens = (await tokenResponse.json()) as {
      access_token: string
      refresh_token: string
      token_type: string
      expires_in: number
    }
    expect(tokens.token_type).toBe('Bearer')
    expect(tokens.expires_in).toBe(3600)

    const listed = await callTool(app, 'list_machines', {}, tokens.access_token)
    expect(listed.isError).toBe(false)
    const created = await callTool(
      app,
      'create_enrollment_token',
      { label: 'oauth-create' },
      tokens.access_token,
    )
    expect(created.isError).toBe(false)

    const refreshedResponse = await app.request('/api/mcp/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: client.client_id,
      }).toString(),
    })
    expect(refreshedResponse.status).toBe(200)
    const refreshed = (await refreshedResponse.json()) as {
      access_token: string
      refresh_token: string
    }
    expect(refreshed.access_token).not.toBe(tokens.access_token)
    // A stale access token is rejected at the HTTP boundary, not as a tool error.
    const oldAccess = await mcpPost(
      app,
      { jsonrpc: '2.0', id: 99, method: 'tools/list' },
      tokens.access_token,
    )
    expect(oldAccess.status).toBe(401)

    const viewerTokens = new McpOAuthService(
      context.services.db,
      context.services.config,
      context.services.logger,
    )
    const viewerTokensResult = viewerTokens.issueTokens({
      clientId: client.client_id,
      userId: viewerId,
      scope: 'mcp',
    })
    const viewerRead = await callTool(app, 'list_machines', {}, viewerTokensResult.access_token)
    expect(viewerRead.isError).toBe(false)
    const viewerDenied = await callTool(
      app,
      'create_enrollment_token',
      { label: 'viewer-no' },
      viewerTokensResult.access_token,
    )
    expect(viewerDenied.isError).toBe(true)
    expect(viewerDenied.structured?.error?.code).toBe('forbidden')

    const revoked = await app.request('/api/mcp/oauth/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        token: refreshed.access_token,
        client_id: client.client_id,
      }).toString(),
    })
    expect(revoked.status).toBe(200)
    const afterRevoke = await mcpPost(
      app,
      { jsonrpc: '2.0', id: 100, method: 'tools/list' },
      refreshed.access_token,
    )
    expect(afterRevoke.status).toBe(401)

    const auditEvents = context.services.audit.list(100, undefined, 'mcp.tool.called')
    expect(auditEvents.some((event) => event.actorId === adminId)).toBe(true)
    expect(auditEvents.some((event) => event.actorId === viewerId)).toBe(true)
  })
})
