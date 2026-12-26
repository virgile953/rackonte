/**
 * Compare observable HTTP responses between the pre-refactoring application
 * and the current one, using identical seeded fixtures and a fake session.
 *
 * Usage:
 *   bun run test:api-compat
 *   bun run test:api-compat --baseline-revision 6c6c90c
 *   bun run test:api-compat --baseline /path/to/pre-refactor-worktree
 *
 * By default an isolated temporary Git worktree is created from the local
 * baseline revision and its dependencies are installed. Explicit baseline
 * worktrees must already have dependencies installed. The script
 * deliberately uses each tree's own application composition and database
 * package so that the comparison exercises the real handlers of both
 * versions. No network listeners or production data are used.
 */
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { acquireBaseline, DEFAULT_BASELINE_REVISION } from './lib/baseline-worktree.ts'

const MACHINE_ID = 'compat-machine'
const NOW = Date.now() - 5 * 60_000

interface ContextLike {
  services: {
    config: { appUrl: string }
    logger: unknown
  }
  runtime: { sqlite: { exec: (sql: string) => unknown } }
  close: () => void
}

function seed(context: ContextLike) {
  const ts = NOW
  context.runtime.sqlite.exec(`
    UPDATE app_settings SET value=json_set(value,'$.instanceName','Compatibility lab') WHERE key='general';
    INSERT INTO machines (
      id, display_name, hostname, status, category, availability_policy, provider,
      tags, notes, os, os_version, kernel, architecture, agent_version, protocol_version,
      boot_id, session_id, first_seen_at, last_seen_at, last_heartbeat_at,
      last_observation_at, last_status_change_at, uptime_seconds, cpu_pct, cpu_cores,
      memory_pct, memory_used_bytes, memory_total_bytes, storage_pct, storage_used_bytes,
      storage_total_bytes, net_rx_bps, net_tx_bps, ip_addresses, tailscale_dns_name,
      monitoring_enabled, maintenance_until, incidents_muted, unreachable_after_seconds,
      offline_after_seconds, incident_grace_seconds, agent_update_available,
      agent_previous_version, simulated, enrollment_method, ssh_host, ssh_port,
      ssh_username, ssh_credential_ref, ssh_host_key_fingerprint, tailscale_hostname,
      host_key_status, management_enabled, management_network, passwordless_sudo,
      ssh_last_checked_at, ssh_last_success_at, management_capabilities, capabilities,
      created_by, created_at, updated_at
    ) VALUES (
      '${MACHINE_ID}', 'Compat machine', 'compat-host', 'online', 'server', 'always-on', 'test',
      '["lab"]', 'fixture', 'Ubuntu', '24.04', '6.8.0-generic', 'x86_64', '0.9.0', 1,
      'boot-1', 'session-1', ${ts - 3_600_000}, ${ts}, ${ts},
      ${ts}, ${ts - 86_400_000}, 3600, 12.5, 4,
      34.2, 4294967296, 8589934592, 41.5, 42949672960, 107374182400, 1024, 2048,
      '["10.0.0.10"]', NULL,
      1, NULL, 0, 20,
      60, 120, 0,
      NULL, 0, 'token', '10.0.0.10', 22,
      'root', 'default', NULL, NULL,
      'trusted', 0, NULL, NULL,
      NULL, NULL, NULL, '["telemetry","commands"]',
      NULL, ${ts - 86_400_000}, ${ts}
    );

    INSERT INTO telemetry_snapshots (
      machine_id, session_id, boot_id, sequence, observed_at, received_at,
      cpu_pct, cpu_user_pct, cpu_system_pct, cpu_iowait_pct, cpu_steal_pct,
      per_core, load1, load5, load15, memory_total_bytes, memory_used_bytes,
      memory_available_bytes, memory_cached_bytes, swap_total_bytes, swap_used_bytes,
      net_rx_bps, net_tx_bps, disk_read_bps, disk_write_bps, storage_pct,
      storage_used_bytes, storage_total_bytes, temperature_max_c, uptime_seconds,
      process_count, gpu
    ) VALUES (
      '${MACHINE_ID}', 'session-1', 'boot-1', 1, ${ts}, ${ts},
      12.5, 8.5, 4, 0, 0,
      '[10,15,12.5,11]', 0.5, 0.6, 0.7, 8589934592, 4294967296,
      4294967296, 1073741824, 0, 0,
      1024, 2048, 4096, 8192, 41.5,
      42949672960, 107374182400, 45, 3600,
      210, NULL
    );

    INSERT INTO network_interfaces (
      machine_id, name, classification, addresses, speed_mbps, link_up, monitored,
      accounting, last_seen_at
    ) VALUES ('${MACHINE_ID}', 'eth0', 'public', '["10.0.0.10"]', 1000, 1, 1, 1, ${ts});

    INSERT INTO network_interface_samples (
      machine_id, snapshot_sequence, observed_at, interface, rx_bytes, tx_bytes,
      rx_packets, tx_packets, rx_errors, tx_errors, rx_dropped, tx_dropped, rx_bps,
      tx_bps, classification
    ) VALUES (
      '${MACHINE_ID}', 1, ${ts}, 'eth0', 1000000, 2000000, 1000, 2000, 0, 0, 0, 0,
      1024, 2048, 'public'
    );

    INSERT INTO filesystem_samples (
      machine_id, snapshot_sequence, observed_at, mount, fs_type, device, total_bytes,
      used_bytes, available_bytes, read_only
    ) VALUES (
      '${MACHINE_ID}', 1, ${ts}, '/', 'ext4', '/dev/sda1', 107374182400, 42949672960,
      64424509440, 0
    );

    UPDATE speedtest_servers SET created_at = ${ts}, updated_at = ${ts};
  `)
}

function fakeAuth(role: string | null) {
  const session =
    role === null
      ? null
      : {
          user: {
            id: `compat-${role}`,
            email: `${role}@example.test`,
            name: role,
            role,
          },
          session: {
            id: `session-${role}`,
            createdAt: new Date(NOW),
            updatedAt: new Date(NOW),
            expiresAt: new Date(NOW + 86_400_000),
          },
        }
  return {
    api: {
      getSession: async () => session,
      signOut: async () => new Response(null, { status: 200 }),
    },
    handler: async () => Response.json({ ok: true }),
  }
}

/**
 * Environmental measurements are validated semantically rather than compared
 * byte-for-byte across schemas. Every other field — including storage
 * configuration and paths — remains subject to strict equality.
 */
const DYNAMIC_MEASUREMENTS: Record<
  string,
  { description: string; validate: (value: unknown) => string | null }
> = {
  '$.body.databaseBytes': {
    description: 'SQLite database file size in bytes (grows with additive migrations)',
    validate: (value) => {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        return `expected non-negative integer bytes, received ${JSON.stringify(value)}`
      }
      return null
    },
  },
}

function normalizeDynamicMeasurements(
  value: unknown,
  at = '$',
): { value: unknown; issues: string[] } {
  const issues: string[] = []
  const visit = (current: unknown, path: string): unknown => {
    const rule = DYNAMIC_MEASUREMENTS[path]
    if (rule) {
      const issue = rule.validate(current)
      if (issue) issues.push(`${path}: ${issue} (${rule.description})`)
      return `<verified-dynamic:${path}>`
    }
    if (Array.isArray(current))
      return current.map((item, index) => visit(item, `${path}[${index}]`))
    if (current && typeof current === 'object') {
      const out: Record<string, unknown> = {}
      for (const [key, child] of Object.entries(current)) {
        out[key] = visit(child, `${path}.${key}`)
      }
      return out
    }
    return current
  }
  return { value: visit(value, at), issues }
}

const TIMESTAMP_KEYS = new Set([
  'time',
  'serverTime',
  'generatedAt',
  'currentTime',
  'asOf',
  'ageSeconds',
  'nextRunAt',
  'nextCheckAt',
  'nextScheduledAt',
  'scannedAt',
  'checkedAt',
  'probedAt',
  'startedAt',
  'finishedAt',
  'lastUsedAt',
])

function normalize(value: unknown, key = ''): unknown {
  if (TIMESTAMP_KEYS.has(key)) return '<variable>'
  if (Array.isArray(value)) return value.map((item) => normalize(item))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [childKey, child] of Object.entries(value)) {
      out[childKey] = normalize(child, childKey)
    }
    return out
  }
  return value
}

interface Case {
  name: string
  method: string
  path: string
  role: 'anonymous' | 'viewer' | 'admin'
  body?: unknown
  headers?: Record<string, string>
}

const cases: Case[] = [
  { name: 'health', method: 'GET', path: '/api/v1/health', role: 'anonymous' },
  { name: 'auth me', method: 'GET', path: '/api/v1/auth/me', role: 'admin' },
  { name: 'machines list', method: 'GET', path: '/api/v1/machines', role: 'admin' },
  {
    name: 'machine detail',
    method: 'GET',
    path: `/api/v1/machines/${MACHINE_ID}`,
    role: 'admin',
  },
  {
    name: 'machine latest',
    method: 'GET',
    path: `/api/v1/machines/${MACHINE_ID}/latest`,
    role: 'admin',
  },
  {
    name: 'machine history',
    method: 'GET',
    path: `/api/v1/machines/${MACHINE_ID}/history?range=1h`,
    role: 'admin',
  },
  {
    name: 'machine interfaces',
    method: 'GET',
    path: `/api/v1/machines/${MACHINE_ID}/interfaces`,
    role: 'admin',
  },
  {
    name: 'machine network usage',
    method: 'GET',
    path: `/api/v1/machines/${MACHINE_ID}/network-usage?range=24h`,
    role: 'admin',
  },
  {
    name: 'machine processes',
    method: 'GET',
    path: `/api/v1/machines/${MACHINE_ID}/processes`,
    role: 'admin',
  },
  {
    name: 'machine credentials',
    method: 'GET',
    path: `/api/v1/machines/${MACHINE_ID}/credentials`,
    role: 'admin',
  },
  { name: 'overview', method: 'GET', path: '/api/v1/overview', role: 'admin' },
  { name: 'incidents', method: 'GET', path: '/api/v1/incidents', role: 'admin' },
  { name: 'alert rules', method: 'GET', path: '/api/v1/alert-rules', role: 'admin' },
  { name: 'settings', method: 'GET', path: '/api/v1/settings', role: 'admin' },
  { name: 'speedtest servers', method: 'GET', path: '/api/v1/speedtest/servers', role: 'admin' },
  { name: 'monitors', method: 'GET', path: '/api/v1/monitors', role: 'admin' },
  { name: 'notifications', method: 'GET', path: '/api/v1/notifications', role: 'admin' },
  { name: 'latency targets', method: 'GET', path: '/api/v1/latency/targets', role: 'admin' },
  { name: 'operations', method: 'GET', path: '/api/v1/operations', role: 'admin' },
  {
    name: 'provisioning options',
    method: 'GET',
    path: '/api/v1/provisioning/options',
    role: 'admin',
  },
  { name: 'agent releases', method: 'GET', path: '/api/v1/agent-releases', role: 'admin' },
  { name: 'enrollment tokens', method: 'GET', path: '/api/v1/enrollment-tokens', role: 'admin' },
  { name: 'backups', method: 'GET', path: '/api/v1/backups', role: 'admin' },
  { name: 'events', method: 'GET', path: '/api/v1/events', role: 'admin' },
  { name: 'containers', method: 'GET', path: '/api/v1/containers', role: 'admin' },
  { name: 'services', method: 'GET', path: '/api/v1/services', role: 'admin' },
  { name: 'network', method: 'GET', path: '/api/v1/network', role: 'admin' },
  { name: 'quotas', method: 'GET', path: '/api/v1/quotas', role: 'admin' },
  { name: 'rollouts', method: 'GET', path: '/api/v1/rollouts', role: 'admin' },
  { name: 'audit', method: 'GET', path: '/api/v1/audit', role: 'admin' },
  { name: 'storage', method: 'GET', path: '/api/v1/system/storage', role: 'admin' },
  {
    name: 'missing machine',
    method: 'GET',
    path: '/api/v1/machines/does-not-exist',
    role: 'admin',
  },
  {
    name: 'invalid history range',
    method: 'GET',
    path: `/api/v1/machines/${MACHINE_ID}/history?range=bogus`,
    role: 'admin',
  },
  { name: 'anonymous machines', method: 'GET', path: '/api/v1/machines', role: 'anonymous' },
  {
    name: 'viewer cannot create monitor',
    method: 'POST',
    path: '/api/v1/monitors',
    role: 'viewer',
    body: {},
  },
  {
    name: 'validation failure',
    method: 'PATCH',
    path: '/api/v1/settings/general',
    role: 'admin',
    body: { displayName: 42 },
  },
]

type CompatApp = {
  request(
    input: string,
    init?: RequestInit,
    env?: { remoteAddress: string },
  ): Response | Promise<Response>
}

// Deliberate changes after the pre-refactoring baseline are listed explicitly so
// new accidental compatibility regressions remain visible.
const KNOWN_DIFFERENCES = [
  {
    caseName: 'machine detail',
    prefix: '$.body.actions[',
    reason: 'operating-mode permission reasons use the centralized policy code/message',
  },
  {
    caseName: 'machine detail',
    prefix: '$.body.platform',
    reason: 'additive machine platform field for Windows support',
  },
  {
    caseName: 'machines list',
    prefix: '$.body.machines[0].platform',
    reason: 'additive machine platform field for Windows support',
  },
  {
    caseName: 'overview',
    prefix: '$.body.machines[0].platform',
    reason: 'additive machine platform field for Windows support',
  },
  {
    caseName: 'anonymous machines',
    prefix: '$.body.machines[0].platform',
    reason: 'additive machine platform field for Windows support',
  },
  {
    caseName: 'machine detail',
    prefix: '$.body.interfaces[0].displayName',
    reason: 'additive Windows interface display name',
  },
  {
    caseName: 'machine detail',
    prefix: '$.body.interfaces[0].description',
    reason: 'additive Windows interface description',
  },
  {
    caseName: 'machine detail',
    prefix: '$.body.interfaces[0].mac',
    reason: 'additive Windows interface MAC address',
  },
  {
    caseName: 'machine detail',
    prefix: '$.body.interfaces[0].mtu',
    reason: 'additive Windows interface MTU',
  },
  {
    caseName: 'machine interfaces',
    prefix: '$.body[0].displayName',
    reason: 'additive Windows interface display name',
  },
  {
    caseName: 'machine interfaces',
    prefix: '$.body[0].description',
    reason: 'additive Windows interface description',
  },
  {
    caseName: 'machine interfaces',
    prefix: '$.body[0].mac',
    reason: 'additive Windows interface MAC address',
  },
  {
    caseName: 'machine interfaces',
    prefix: '$.body[0].mtu',
    reason: 'additive Windows interface MTU',
  },
  {
    caseName: 'network',
    prefix: '$.body.interfaces[0].displayName',
    reason: 'additive Windows interface display name',
  },
  {
    caseName: 'network',
    prefix: '$.body.interfaces[0].description',
    reason: 'additive Windows interface description',
  },
  {
    caseName: 'network',
    prefix: '$.body.interfaces[0].mac',
    reason: 'additive Windows interface MAC address',
  },
  {
    caseName: 'network',
    prefix: '$.body.interfaces[0].mtu',
    reason: 'additive Windows interface MTU',
  },
  {
    caseName: 'machine latest',
    prefix: '$.body.snapshot.memoryCommitUsedBytes',
    reason: 'additive Windows commit memory field',
  },
  {
    caseName: 'machine latest',
    prefix: '$.body.snapshot.memoryCommitLimitBytes',
    reason: 'additive Windows commit limit field',
  },
  {
    caseName: 'machine latest',
    prefix: '$.body.snapshot.memoryCommitPeakBytes',
    reason: 'additive Windows commit peak field',
  },
  {
    caseName: 'machine latest',
    prefix: '$.body.filesystems[0].label',
    reason: 'additive Windows filesystem volume label',
  },
]

function makeApp(
  module: { createApp: (input: unknown) => CompatApp },
  context: ContextLike,
  role: string | null,
) {
  return module.createApp({
    config: context.services.config,
    services: context.services,
    auth: fakeAuth(role),
    logger: context.services.logger,
  })
}

function firstDifference(a: unknown, b: unknown, at = '$'): string | null {
  if (typeof a !== typeof b) return `${at}: type ${typeof a} != ${typeof b}`
  if (a === null || b === null || typeof a !== 'object') {
    return Object.is(a, b) ? null : `${at}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`
  }
  if (Array.isArray(a) !== Array.isArray(b)) return `${at}: array mismatch`
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return `${at}: length ${a.length} != ${b.length}`
    for (let index = 0; index < a.length; index++) {
      const diff = firstDifference(a[index], b[index], `${at}[${index}]`)
      if (diff) return diff
    }
    return null
  }
  const aRecord = a as Record<string, unknown>
  const bRecord = b as Record<string, unknown>
  const keys = new Set([...Object.keys(aRecord), ...Object.keys(bRecord)])
  for (const key of keys) {
    if (!(key in aRecord)) return `${at}.${key}: missing on baseline`
    if (!(key in bRecord)) return `${at}.${key}: missing on current`
    const diff = firstDifference(aRecord[key], bRecord[key], `${at}.${key}`)
    if (diff) return diff
  }
  return null
}

async function runCase(app: CompatApp, testCase: Case, appUrl: string) {
  const role = testCase.role === 'anonymous' ? null : testCase.role
  const headers = new Headers({ origin: appUrl, ...testCase.headers })
  if (testCase.body !== undefined) headers.set('content-type', 'application/json')
  if (role) headers.set('x-compat-role', role)
  const response = await app.request(
    testCase.path,
    {
      method: testCase.method,
      headers,
      body: testCase.body === undefined ? undefined : JSON.stringify(testCase.body),
    },
    { remoteAddress: '10.0.0.1' },
  )
  const text = await response.text()
  let body: unknown = text
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    // keep text
  }
  return {
    status: response.status,
    contentType: response.headers.get('content-type')?.split(';')[0] ?? null,
    body: normalize(body),
  }
}

async function runCompatibility(): Promise<void> {
  const baseline = await acquireBaseline({
    root: process.cwd(),
    tool: 'test:api-compat',
    requiredPaths: ['tests/helpers.ts', 'apps/server/src/app.ts'],
    envWorktree: 'API_COMPAT_BASELINE',
    envRevision: 'API_COMPAT_BASELINE_REVISION',
    defaultRevision: DEFAULT_BASELINE_REVISION,
    needsNodeModules: true,
  })
  try {
    const baselineHelpers = await import(
      pathToFileURL(path.resolve(baseline.path, 'tests/helpers.ts')).href
    )
    const baselineAppModule = await import(
      pathToFileURL(path.resolve(baseline.path, 'apps/server/src/app.ts')).href
    )
    const currentHelpers = await import(pathToFileURL(path.resolve('tests/helpers.ts')).href)
    const currentAppModule = await import(
      pathToFileURL(path.resolve('apps/server/src/app.ts')).href
    )
    const baselineContext = baselineHelpers.createTestContext() as ContextLike
    const currentContext = currentHelpers.createTestContext() as ContextLike
    const cleanup = () => {
      baselineContext.close()
      currentContext.close()
    }
    try {
      seed(baselineContext)
      seed(currentContext)

      const results: Array<{ name: string; ok: boolean; message?: string }> = []
      for (const testCase of cases) {
        const baselineApp = makeApp(baselineAppModule, baselineContext, testCase.role)
        const currentApp = makeApp(currentAppModule, currentContext, testCase.role)
        const [baselineResult, current] = await Promise.all([
          runCase(baselineApp, testCase, baselineContext.services.config.appUrl),
          runCase(currentApp, testCase, currentContext.services.config.appUrl),
        ])
        // Validate each build against its own source before comparing all other fields.
        if (testCase.name === 'health') {
          for (const [result, root] of [
            [baselineResult, baseline.path],
            [current, process.cwd()],
          ] as const) {
            const file = Bun.file(path.join(root, 'version.json'))
            const expected = (await file.exists()) ? (await file.json()).server : '0.1.0'
            const body = result.body as { version: string }
            if (typeof expected !== 'string' || body?.version !== expected)
              throw new Error(
                `Health version mismatch in ${root}: expected ${expected}, got ${body?.version}`,
              )
            result.body = { ...body, version: '<validated source version>' }
          }
        }
        const baselineSemantic = normalizeDynamicMeasurements(baselineResult)
        const currentSemantic = normalizeDynamicMeasurements(current)
        let diff: string | null = null
        const semanticIssues = [
          ...baselineSemantic.issues.map((issue) => `baseline ${issue}`),
          ...currentSemantic.issues.map((issue) => `current ${issue}`),
        ]
        if (semanticIssues.length > 0) {
          diff = semanticIssues.join('; ')
        } else {
          diff = firstDifference(baselineSemantic.value, currentSemantic.value)
        }
        const known =
          diff === null
            ? undefined
            : KNOWN_DIFFERENCES.find(
                (entry) => entry.caseName === testCase.name && diff.startsWith(entry.prefix),
              )
        results.push({
          name: testCase.name,
          ok: diff === null || known !== undefined,
          message: known ? `known deliberate change: ${known.reason}` : (diff ?? undefined),
        })
      }

      // The only deliberate addition in Phase 6.5A: expose the application mode so
      // clients can adapt without probing a mutating endpoint.
      const currentApp = makeApp(currentAppModule, currentContext, 'admin')
      const modeResponse = await currentApp.request(
        '/api/v1/system/mode',
        {
          headers: { 'x-compat-role': 'admin', origin: currentContext.services.config.appUrl },
        },
        { remoteAddress: '10.0.0.1' },
      )
      const modeBody = (await modeResponse.json()) as Record<string, unknown>
      const modeOk =
        modeResponse.status === 200 &&
        modeBody.demoMode === false &&
        modeBody.simulatorEnabled === false &&
        typeof modeBody.speedtestEnabled === 'boolean' &&
        typeof modeBody.provisioningEnabled === 'boolean'
      results.push({
        name: 'system mode (new endpoint)',
        ok: modeOk,
        message: modeOk
          ? undefined
          : `unexpected response ${modeResponse.status} ${JSON.stringify(modeBody)}`,
      })

      const failed = results.filter((result) => !result.ok)
      for (const result of results) {
        console.log(
          `${result.ok ? 'ok  ' : 'FAIL'} ${result.name}${result.message ? ` - ${result.message}` : ''}`,
        )
      }
      console.log(
        `\n${results.length - failed.length}/${results.length} compatibility cases matched`,
      )
      if (failed.length > 0) process.exitCode = 1
    } finally {
      cleanup()
    }
  } finally {
    await baseline.cleanup()
  }
}

await runCompatibility()
