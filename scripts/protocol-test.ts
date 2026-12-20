#!/usr/bin/env bun
/**
 * Cross-language protocol contract check.
 *
 * 1. The Go agent emits representative agent->server messages from its actual
 *    structs into a temporary directory.
 * 2. This script validates those bytes with the shared TypeScript schemas.
 * 3. The Go test consumes the checked-in server->agent fixtures through its
 *    real decoder, and this script also validates them with the shared schema.
 *
 * Running both directions in one command keeps the JSON wire format honest
 * without introducing a second hand-maintained protocol implementation.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  AgentMessageSchema,
  EnrollmentRequestSchema,
  EnrollmentResponseSchema,
  encodeServerMessage,
  ServerToAgentMessageSchema,
  serverAck,
  serverCommand,
  serverConfig,
  serverError,
  serverHello,
  serverLatencyPlan,
  serverRevoked,
} from '../packages/protocol/src/index.ts'

const root = resolve(import.meta.dir, '..')
const output = mkdtempSync(join(tmpdir(), 'monitoring-protocol-'))
const serverFixtures = join(root, 'packages', 'protocol', 'fixtures', 'server')
let failed = false

function fail(message: string): void {
  failed = true
  console.error(message)
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function validate(
  directory: string,
  schema: { safeParse: (value: unknown) => { success: boolean; error?: { message: string } } },
): void {
  for (const name of readdirSync(directory)
    .filter((file) => file.endsWith('.json'))
    .sort()) {
    const result = schema.safeParse(readJson(join(directory, name)))
    if (!result.success) fail(`${name}: ${result.error?.message ?? 'invalid'}`)
  }
}

const fixtureTime = 1_767_225_600_000
const serverOut = join(output, 'server')
mkdirSync(serverOut, { recursive: true })

/**
 * These messages come from the same constructors and encoder the Bun runtime
 * uses. The Go test decodes the resulting bytes and asserts decoded field
 * values, so server->agent compatibility is no longer fixture-only.
 */
const serverMessages = {
  'hello_ok.json': serverHello({
    protocolVersion: 1,
    serverTime: fixtureTime,
    machineId: 'machine-0001',
    config: {
      intervals: { cpu: 5000, memory: 5000, network: 5000, heartbeat: 10000 },
      enabledCollectors: [],
      monitoredServices: ['ssh.service'],
      accountingInterfaces: ['eth0'],
      dockerEnabled: false,
      updatesEnabled: true,
    },
  }),
  'ack.json': serverAck(42, fixtureTime),
  'config.json': serverConfig({
    intervals: { cpu: 10000, memory: 15000 },
    enabledCollectors: ['cpu', 'memory', 'network'],
    monitoredServices: [],
    accountingInterfaces: [],
    dockerEnabled: true,
    updatesEnabled: false,
  }),
  'hello_ok_monitoring_config.json': serverHello({
    protocolVersion: 1,
    serverTime: fixtureTime,
    machineId: 'machine-0001',
    config: {},
    monitoringConfig: {
      schemaVersion: 1,
      mode: 'managed',
      revision: 7,
      generation: '11111111-1111-4111-8111-111111111111',
      digest: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      config: {
        intervals: {
          cpu: 5000,
          memory: 5000,
          network: 5000,
          diskio: 5000,
          filesystem: 30000,
          docker: 15000,
          systemd: 30000,
          temperature: 15000,
          hardware: 86400000,
          updates: 21600000,
          heartbeat: 10000,
          gpu: 15000,
          tailscale: 60000,
          processes: 5000,
        },
        enabledCollectors: ['cpu', 'memory', 'network'],
        monitoredServices: ['ssh.service'],
        accountingInterfaces: ['eth0'],
      },
    },
  }),
  'config_monitoring_config.json': serverConfig(
    {},
    {
      schemaVersion: 1,
      mode: 'managed',
      revision: 8,
      generation: '11111111-1111-4111-8111-111111111111',
      digest: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
      config: {
        intervals: {
          cpu: 6000,
          memory: 6000,
          network: 5000,
          diskio: 5000,
          filesystem: 30000,
          docker: 15000,
          systemd: 30000,
          temperature: 15000,
          hardware: 86400000,
          updates: 21600000,
          heartbeat: 10000,
          gpu: 15000,
          tailscale: 60000,
          processes: 5000,
        },
        enabledCollectors: ['cpu', 'memory'],
        monitoredServices: [],
        accountingInterfaces: [],
      },
    },
  ),
  'config_monitoring_config_local.json': serverConfig(
    {},
    {
      schemaVersion: 1,
      mode: 'local',
      revision: 9,
      generation: '11111111-1111-4111-8111-111111111111',
      digest: '1111111111111111111111111111111111111111111111111111111111111111',
      config: null,
    },
  ),
  'error.json': serverError('rate_limited', 'slow down', false),
  'revoked.json': serverRevoked('credential rotated'),
  'command_refresh_inventory.json': serverCommand({
    requestId: 'command-refresh-inventory',
    command: 'refresh_inventory',
    payload: {},
    deadline: fixtureTime + 45_000,
  }),
  'command_refresh_collectors.json': serverCommand({
    requestId: 'command-refresh-collectors',
    command: 'refresh_collectors',
    payload: {},
    deadline: fixtureTime + 45_000,
  }),
  'command_refresh_services.json': serverCommand({
    requestId: 'command-refresh-services',
    command: 'refresh_services',
    payload: {},
    deadline: fixtureTime + 45_000,
  }),
  'command_refresh_containers.json': serverCommand({
    requestId: 'command-refresh-containers',
    command: 'refresh_containers',
    payload: {},
    deadline: fixtureTime + 45_000,
  }),
  'command_refresh_updates.json': serverCommand({
    requestId: 'command-refresh-updates',
    command: 'refresh_updates',
    payload: {},
    deadline: fixtureTime + 45_000,
  }),
  'command_latency_refresh.json': serverCommand({
    requestId: 'command-latency-refresh',
    command: 'latency_refresh',
    payload: {},
    deadline: fixtureTime + 45_000,
  }),
  'command_self_uninstall.json': serverCommand({
    requestId: 'command-self-uninstall',
    command: 'self_uninstall',
    payload: { requestedBy: 'user-0001' },
    deadline: fixtureTime + 45_000,
  }),
  'command_speedtest_start.json': serverCommand({
    requestId: 'command-speedtest-start',
    command: 'speedtest_start',
    payload: {
      testId: 'speedtest-0001',
      mode: 'iperf3',
      provider: 'external-iperf3',
      transport: 'tcp',
      candidates: [
        {
          serverId: 'server-0001',
          name: 'Example Speedtest',
          host: 'speedtest.example.com',
          transport: 'tcp',
          ports: [5201, 5202],
          maxDurationSeconds: 30,
          maxStreams: 4,
          maxBitrateMbps: 1000,
          directions: ['download', 'upload'],
        },
      ],
      retry: {
        onBusy: true,
        onRefused: true,
        onTimeout: false,
        maxPortAttempts: 3,
        minDelayMs: 250,
        maxDelayMs: 2000,
      },
      serverFallbackEnabled: true,
      maxServersAttempted: 3,
      downloadDurationSeconds: 10,
      uploadDurationSeconds: 10,
      streams: 4,
      direction: 'both',
      latencyProbes: 5,
      totalTimeoutMs: 120000,
      maxTestBytes: 536870912,
      allowPrivateTargets: false,
      trustedPrivateCidrs: [],
      target: 'Example Speedtest · speedtest.example.com:5201',
    },
    deadline: fixtureTime + 180_000,
  }),
  'command_speedtest_cancel.json': serverCommand({
    requestId: 'command-speedtest-cancel',
    command: 'speedtest_cancel',
    payload: { testId: 'speedtest-0001' },
    deadline: fixtureTime + 45_000,
  }),
  'command_speedtest_probe.json': serverCommand({
    requestId: 'command-speedtest-probe',
    command: 'speedtest_probe',
    payload: {
      serverId: 'server-0001',
      host: 'speedtest.example.com',
      ports: [5201, 5202],
      timeoutMs: 5000,
    },
    deadline: fixtureTime + 45_000,
  }),
  'latency_plan.json': serverLatencyPlan({
    revision: 'latency-0001',
    targets: [
      {
        targetMachineId: 'machine-0002',
        transport: 'tailscale',
        method: 'icmp',
        address: '100.64.0.2',
        port: null,
        intervalSeconds: 60,
        offsetSeconds: 0,
      },
      {
        targetMachineId: 'machine-0003',
        transport: 'lan',
        method: 'tcp',
        address: '192.0.2.30',
        port: 443,
        intervalSeconds: 120,
        offsetSeconds: 30,
      },
    ],
  }),
}

for (const [name, message] of Object.entries(serverMessages)) {
  writeFileSync(join(serverOut, name), `${encodeServerMessage(message)}\n`)
}

try {
  const go = Bun.spawnSync(
    [
      'go',
      '-C',
      'apps/agent',
      'test',
      './internal/protocol',
      '-run',
      'TestProtocolFixtures|TestDecodeTypeScriptServerMessages',
      '-count=1',
      '-v',
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        CONTRACT_AGENT_OUT: output,
        CONTRACT_SERVER_DIR: join(serverFixtures, 'ws'),
        CONTRACT_TS_OUT: serverOut,
      },
      stdout: 'pipe',
      stderr: 'inherit',
    },
  )
  if (go.exitCode !== 0) {
    console.error(go.stdout.toString())
    throw new Error(`go contract test exited with ${go.exitCode}`)
  }

  validate(join(output, 'ws'), AgentMessageSchema)
  validate(join(output, 'http'), EnrollmentRequestSchema)
  const goCatalog = readJson(join(output, 'agent-configuration-catalog.json'))
  const fixtureCatalog = readJson(
    join(root, 'packages', 'protocol', 'fixtures', 'agent-configuration-catalog.json'),
  )
  if (!Bun.deepEquals(goCatalog, fixtureCatalog)) {
    throw new Error(
      'Go collector catalog drifted from packages/protocol/src/agent-configuration.ts fixture',
    )
  }
  validate(serverOut, ServerToAgentMessageSchema)
  validate(join(serverFixtures, 'ws'), ServerToAgentMessageSchema)
  validate(join(serverFixtures, 'http'), {
    safeParse: (value) => EnrollmentResponseSchema.safeParse(value),
  })

  if (failed) {
    throw new Error('protocol fixtures did not match the shared schemas')
  }
  console.log('protocol contracts verified in both directions')
} finally {
  rmSync(output, { recursive: true, force: true })
}

if (failed) process.exit(1)
