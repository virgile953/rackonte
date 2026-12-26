import { afterEach, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { latestSnapshotBundle } from '../apps/server/src/services/telemetry/history-reads.ts'
import {
  filesystemSamples,
  machines,
  networkInterfaceSamples,
  networkInterfaces,
  networkUsageHourly,
  processSamples,
  processStates,
  telemetrySnapshots,
} from '../packages/database/src/index.ts'
import type { TelemetrySnapshot } from '../packages/protocol/src/index.ts'
import { createTestContext, enrollMachine, snapshot, type TestContext } from './helpers.ts'

function network(rxBytes: number, txBytes: number) {
  return [
    {
      interface: 'eth0',
      rxBytes,
      txBytes,
      rxPackets: rxBytes / 1000,
      txPackets: txBytes / 1000,
      rxErrors: 0,
      txErrors: 0,
      rxDropped: 0,
      txDropped: 0,
      rxBps: 0,
      txBps: 0,
      linkUp: true,
      speedMbps: 1000,
      addresses: ['192.0.2.10'],
      classification: 'ethernet' as const,
    },
  ]
}

describe('telemetry ingestion and network accounting', () => {
  let context: TestContext
  afterEach(() => context?.close())

  test('deduplicates sequence numbers and rejects stale live updates', () => {
    context = createTestContext()
    const enrolled = enrollMachine(context)
    context.runtime.db
      .insert(networkInterfaces)
      .values({
        machineId: enrolled.machineId,
        name: 'eth0',
        classification: 'ethernet',
        addresses: [],
        monitored: true,
        accounting: true,
        lastSeenAt: Date.now(),
      })
      .run()
    const now = Date.now()
    const ctx = {
      machineId: enrolled.machineId,
      bootId: 'boot-1',
      sessionId: 'session-1',
      receivedAt: now,
      currentSessionId: null,
    }
    const first = context.services.telemetry.ingest(
      ctx,
      1,
      now - 10_000,
      snapshot({ network: network(1000, 500) }),
    )
    expect(first.accepted).toBe(true)
    const duplicate = context.services.telemetry.ingest(
      ctx,
      1,
      now - 10_000,
      snapshot({ network: network(1000, 500) }),
    )
    expect(duplicate.duplicate).toBe(true)
    const second = context.services.telemetry.ingest(
      ctx,
      2,
      now,
      snapshot({ cpu: { ...snapshot().cpu, usagePct: 42 }, network: network(2000, 1000) }),
    )
    expect(second.accepted).toBe(true)
    // A delayed historical sample must not overwrite newer live state.
    const late = context.services.telemetry.ingest(
      ctx,
      3,
      now - 5000,
      snapshot({ cpu: { ...snapshot().cpu, usagePct: 99 }, network: network(1500, 700) }),
    )
    expect(late.accepted).toBe(true)
    const machine = context.runtime.db
      .select()
      .from(machines)
      .where(eq(machines.id, enrolled.machineId))
      .get()
    expect(machine?.cpuPct).toBe(42)
    expect(machine?.status).toBe('online')
    expect(context.runtime.db.select().from(telemetrySnapshots).all()).toHaveLength(3)
  })

  test('accumulates hourly network usage and ignores counter resets', () => {
    context = createTestContext()
    const enrolled = enrollMachine(context)
    context.runtime.db
      .insert(networkInterfaces)
      .values({
        machineId: enrolled.machineId,
        name: 'eth0',
        classification: 'ethernet',
        addresses: [],
        monitored: true,
        accounting: true,
        lastSeenAt: Date.now(),
      })
      .run()
    const now = Date.now()
    const base = {
      machineId: enrolled.machineId,
      sessionId: 'session-1',
      receivedAt: now,
      currentSessionId: null,
    }
    context.services.telemetry.ingest(
      { ...base, bootId: 'boot-1' },
      1,
      now - 10_000,
      snapshot({ network: network(10_000, 5000) }),
    )
    context.services.telemetry.ingest(
      { ...base, bootId: 'boot-1' },
      2,
      now - 5000,
      snapshot({ network: network(14_000, 7000) }),
    )
    // Reboot: new boot id and counters restart. Must not produce a multi-TB spike.
    context.services.telemetry.ingest(
      { ...base, bootId: 'boot-2' },
      3,
      now,
      snapshot({ network: network(1000, 500) }),
    )
    const usage = context.runtime.db.select().from(networkUsageHourly).all()
    const rx = usage.reduce((sum, row) => sum + row.rxBytes, 0)
    const tx = usage.reduce((sum, row) => sum + row.txBytes, 0)
    expect(rx).toBe(4000)
    expect(tx).toBe(2000)
  })

  test('scopes latest snapshot child rows to the latest session when sequences restart', () => {
    context = createTestContext()
    const enrolled = enrollMachine(context)
    const now = Date.now()
    const ingest = (sessionId: string, observedAt: number, device: string, rxBytes: number) =>
      context.services.telemetry.ingest(
        {
          machineId: enrolled.machineId,
          bootId: 'boot-1',
          sessionId,
          receivedAt: now,
          currentSessionId: null,
        },
        1,
        observedAt,
        snapshot({
          filesystems: [
            {
              mount: '/',
              fsType: 'ext4',
              device,
              totalBytes: 100,
              usedBytes: 50,
              availableBytes: 50,
              readOnly: false,
            },
          ],
          disks: [
            {
              device,
              readBytes: 1,
              writeBytes: 1,
              readOps: 1,
              writeOps: 1,
              readBps: 0,
              writeBps: 0,
              utilizationPct: 0,
              latencyMs: 0,
            },
          ],
          network: network(rxBytes, 100),
        }),
      )
    ingest('session-1', now - 10_000, '/dev/old', 1000)
    ingest('session-2', now, '/dev/new', 2000)
    const bundle = latestSnapshotBundle(context.runtime.db, enrolled.machineId)
    expect(bundle?.snapshot.sessionId).toBe('session-2')
    expect(bundle?.filesystems.map((row) => row.device)).toEqual(['/dev/new'])
    expect(bundle?.disks.map((row) => row.device)).toEqual(['/dev/new'])
    expect(bundle?.network.map((row) => row.rxBytes)).toEqual([2000])
  })

  test('persists per-disk live metrics and round-trips absent legacy fields as null', () => {
    context = createTestContext()
    const enrolled = enrollMachine(context)
    const now = Date.now()
    const result = context.services.telemetry.ingest(
      {
        machineId: enrolled.machineId,
        bootId: 'boot-1',
        sessionId: 'session-1',
        receivedAt: now,
        currentSessionId: null,
      },
      1,
      now,
      snapshot({
        disks: [
          {
            device: 'legacy-disk',
            readBytes: 10,
            writeBytes: 20,
            readOps: 1,
            writeOps: 2,
            readBps: null,
            writeBps: null,
            utilizationPct: null,
            latencyMs: null,
          },
          {
            device: 'modern-disk',
            readBytes: 30,
            writeBytes: 40,
            readOps: 3,
            writeOps: 4,
            readBps: 1000,
            writeBps: 2000,
            utilizationPct: 12.5,
            latencyMs: 1.5,
            readIops: 25,
            writeIops: 26,
            readLatencyMs: 0.75,
            writeLatencyMs: 1.25,
            queueLength: 2,
          },
          {
            device: 'null-metrics-disk',
            readBytes: 50,
            writeBytes: 60,
            readOps: 5,
            writeOps: 6,
            readBps: 200,
            writeBps: 300,
            utilizationPct: null,
            latencyMs: null,
            readIops: null,
            writeIops: null,
            readLatencyMs: null,
            writeLatencyMs: null,
            queueLength: null,
          },
        ],
      }),
    )
    expect(result.accepted).toBe(true)
    const bundle = latestSnapshotBundle(context.runtime.db, enrolled.machineId)
    expect(bundle).not.toBeNull()
    const legacy = bundle?.disks.find((disk) => disk.device === 'legacy-disk')
    expect(legacy).toMatchObject({
      readBps: null,
      writeBps: null,
      readIops: null,
      writeIops: null,
      readLatencyMs: null,
      writeLatencyMs: null,
      queueLength: null,
    })
    const modern = bundle?.disks.find((disk) => disk.device === 'modern-disk')
    expect(modern).toMatchObject({
      readBps: 1000,
      writeBps: 2000,
      readIops: 25,
      writeIops: 26,
      readLatencyMs: 0.75,
      writeLatencyMs: 1.25,
      queueLength: 2,
    })
    const nullMetrics = bundle?.disks.find((disk) => disk.device === 'null-metrics-disk')
    expect(nullMetrics).toMatchObject({
      readBps: 200,
      writeBps: 300,
      readIops: null,
      writeIops: null,
      readLatencyMs: null,
      writeLatencyMs: null,
      queueLength: null,
    })
  })

  test('aggregates disk throughput only over finite rates and preserves null when unavailable', () => {
    context = createTestContext()
    const enrolled = enrollMachine(context)
    const now = Date.now()
    const ingest = (sequence: number, disks: TelemetrySnapshot['disks']) =>
      context.services.telemetry.ingest(
        {
          machineId: enrolled.machineId,
          bootId: 'boot-1',
          sessionId: 'session-1',
          receivedAt: now,
          currentSessionId: null,
        },
        sequence,
        now + sequence,
        snapshot({ disks }),
      )
    const disk = (
      device: string,
      readBps: number | null,
      writeBps: number | null,
    ): TelemetrySnapshot['disks'][number] => ({
      device,
      readBytes: 1,
      writeBytes: 1,
      readOps: 1,
      writeOps: 1,
      readBps,
      writeBps,
      utilizationPct: null,
      latencyMs: null,
    })
    expect(ingest(1, []).accepted).toBe(true)
    expect(ingest(2, [disk('sda', null, null), disk('sdb', null, null)]).accepted).toBe(true)
    expect(
      ingest(3, [
        disk('sda', null, 200),
        disk('sdb', 500, null),
        disk('sdc', 250, 50),
        disk('sdd', Number.NaN, Number.POSITIVE_INFINITY),
      ]).accepted,
    ).toBe(true)
    const rows = context.runtime.db
      .select()
      .from(telemetrySnapshots)
      .all()
      .sort((a, b) => a.sequence - b.sequence)
    expect(rows.map((row) => [row.sequence, row.diskReadBps, row.diskWriteBps])).toEqual([
      [1, null, null],
      [2, null, null],
      [3, 750, 250],
    ])
  })

  test('stores samples only for physical, Tailscale and accounting interfaces', () => {
    context = createTestContext()
    const enrolled = enrollMachine(context)
    const now = Date.now()
    const iface = (
      name: string,
      classification: 'ethernet' | 'tailscale' | 'docker' | 'loopback',
      addresses: string[],
    ) => ({
      interface: name,
      rxBytes: 1000,
      txBytes: 500,
      rxPackets: 10,
      txPackets: 5,
      rxErrors: 0,
      txErrors: 0,
      rxDropped: 0,
      txDropped: 0,
      rxBps: 10,
      txBps: 5,
      linkUp: true,
      speedMbps: null,
      addresses,
      classification,
    })
    context.services.telemetry.ingest(
      {
        machineId: enrolled.machineId,
        bootId: 'boot-1',
        sessionId: 'session-1',
        receivedAt: now,
        currentSessionId: null,
      },
      1,
      now,
      snapshot({
        network: [
          iface('eth0', 'ethernet', ['192.0.2.10']),
          iface('tailscale0', 'tailscale', ['100.64.0.5']),
          iface('docker0', 'docker', ['172.17.0.1']),
          iface('lo', 'loopback', ['127.0.0.1']),
        ],
      }),
    )
    const samples = context.runtime.db
      .select({ interface: networkInterfaceSamples.interface })
      .from(networkInterfaceSamples)
      .all()
      .map((row) => row.interface)
      .sort()
    expect(samples).toEqual(['eth0', 'tailscale0'])
    expect(context.runtime.db.select().from(networkInterfaces).all()).toHaveLength(4)
  })

  test('rejects sessions that do not match the authenticated WebSocket session', () => {
    context = createTestContext()
    const enrolled = enrollMachine(context)
    const result = context.services.telemetry.ingest(
      {
        machineId: enrolled.machineId,
        bootId: 'boot',
        sessionId: 'attacker-session',
        receivedAt: Date.now(),
        currentSessionId: 'real-session',
      },
      1,
      Date.now(),
      snapshot(),
    )
    expect(result.accepted).toBe(false)
    expect(result.reason).toBe('session_mismatch')
  })

  test('broadcasts the authoritative accounting rates, not the sum of every interface', () => {
    context = createTestContext()
    const enrolled = enrollMachine(context)
    const now = Date.now()
    const base = {
      machineId: enrolled.machineId,
      bootId: 'boot-1',
      sessionId: 'session-1',
      receivedAt: now,
      currentSessionId: null,
    }
    let payload: { netRxBps: number; netTxBps: number } | undefined
    const unsubscribe = context.services.bus.on('telemetry.received', (event) => {
      payload = event
    })
    const iface = (
      name: string,
      classification: 'ethernet' | 'tailscale' | 'docker',
      rxBps: number,
      txBps: number,
    ) => ({
      interface: name,
      rxBytes: 1000,
      txBytes: 500,
      rxPackets: 10,
      txPackets: 5,
      rxErrors: 0,
      txErrors: 0,
      rxDropped: 0,
      txDropped: 0,
      rxBps,
      txBps,
      linkUp: true,
      speedMbps: null,
      addresses: [],
      classification,
    })
    context.services.telemetry.ingest(
      base,
      1,
      now,
      snapshot({
        network: [
          iface('eth0', 'ethernet', 120, 80),
          iface('tailscale0', 'tailscale', 900, 700),
          iface('docker0', 'docker', 500, 400),
        ],
      }),
    )
    unsubscribe()
    expect(payload?.netRxBps).toBe(120)
    expect(payload?.netTxBps).toBe(80)
  })

  test('persists process state, samples at most once per minute, and ignores stale reports', () => {
    context = createTestContext()
    const enrolled = enrollMachine(context)
    const process = (pid: number, cpuPct: number, memoryBytes: number) => ({
      pid,
      startedAt: 1_700_000_000_000,
      name: `proc-${pid}`,
      command: `command-${pid}`,
      state: 'S',
      threads: 2,
      cpuPct,
      cpuLazyPct: cpuPct / 2,
      memoryBytes,
      memoryPct: memoryBytes / 100_000_000,
    })
    const now = Date.now()
    const first = context.services.telemetry.recordProcesses(
      enrolled.machineId,
      now - 120_000,
      now,
      200,
      [process(1, 25, 10_000_000), process(2, 5, 30_000_000)],
    )
    expect(first.accepted).toBe(true)
    expect(context.runtime.db.select().from(processStates).all()).toHaveLength(1)
    expect(context.runtime.db.select().from(processSamples).all()).toHaveLength(2)

    // The live list updates even when history is still inside its one-minute window.
    const second = context.services.telemetry.recordProcesses(
      enrolled.machineId,
      now - 90_000,
      now,
      201,
      [process(1, 40, 12_000_000)],
    )
    expect(second.accepted).toBe(true)
    expect(context.runtime.db.select().from(processStates).get()?.processes[0]?.cpuPct).toBe(40)
    expect(context.runtime.db.select().from(processSamples).all()).toHaveLength(2)

    // An out-of-order report must not replace newer live state or history.
    const stale = context.services.telemetry.recordProcesses(
      enrolled.machineId,
      now - 130_000,
      now,
      190,
      [process(9, 99, 99_000_000)],
    )
    expect(stale).toEqual({ accepted: true, reason: 'stale_report' })
    expect(context.runtime.db.select().from(processStates).get()?.totalProcessCount).toBe(201)
    expect(context.runtime.db.select().from(processSamples).all()).toHaveLength(2)

    const third = context.services.telemetry.recordProcesses(
      enrolled.machineId,
      now - 30_000,
      now,
      202,
      [process(1, 12, 11_000_000)],
    )
    expect(third.accepted).toBe(true)
    expect(context.runtime.db.select().from(processSamples).all()).toHaveLength(3)

    // Live snapshots update every report, but the durable JSON row is throttled
    // so a 5-second process collector does not create constant SQLite writes.
    const fourth = context.services.telemetry.recordProcesses(
      enrolled.machineId,
      now - 20_000,
      now,
      203,
      [process(1, 18, 13_000_000)],
    )
    expect(fourth.accepted).toBe(true)
    expect(context.runtime.db.select().from(processStates).get()?.totalProcessCount).toBe(202)
    expect(context.services.telemetry.latestProcesses(enrolled.machineId)?.totalProcessCount).toBe(
      203,
    )
    expect(context.runtime.db.select().from(processSamples).all()).toHaveLength(3)
  })

  test('persists additive Windows memory, volume and interface metadata', () => {
    context = createTestContext()
    const enrolled = enrollMachine(context)
    const now = Date.now()
    const ctx = {
      machineId: enrolled.machineId,
      bootId: 'boot-win',
      sessionId: 'session-win',
      receivedAt: now,
      currentSessionId: null,
    }
    const base = snapshot()
    const result = context.services.telemetry.ingest(
      ctx,
      1,
      now,
      snapshot({
        memory: {
          ...base.memory,
          swapTotalBytes: 2_000_000_000,
          swapUsedBytes: 500_000_000,
          commitUsedBytes: 3_000_000_000,
          commitLimitBytes: 10_000_000_000,
          commitPeakBytes: 4_000_000_000,
        },
        filesystems: [
          {
            mount: 'C:',
            fsType: 'NTFS',
            device: '\\\\\\\\?\\\\Volume{1}\\\\',
            label: 'System',
            totalBytes: 100_000_000_000,
            usedBytes: 40_000_000_000,
            availableBytes: 60_000_000_000,
            readOnly: false,
          },
        ],
        network: [
          {
            interface: '\\\\Device\\\\{GUID}',
            name: 'Ethernet',
            description: 'Intel Ethernet Adapter',
            mac: '00:11:22:33:44:55',
            mtu: 1500,
            rxBytes: 1000,
            txBytes: 500,
            rxPackets: 10,
            txPackets: 5,
            rxErrors: 0,
            txErrors: 0,
            rxDropped: 0,
            txDropped: 0,
            rxBps: 10,
            txBps: 5,
            linkUp: true,
            speedMbps: 1000,
            addresses: ['192.0.2.20'],
            classification: 'ethernet',
          },
        ],
      }),
    )
    expect(result.accepted).toBe(true)
    const storedSnapshot = context.runtime.db.select().from(telemetrySnapshots).get()
    expect(storedSnapshot?.memoryCommitUsedBytes).toBe(3_000_000_000)
    expect(storedSnapshot?.memoryCommitLimitBytes).toBe(10_000_000_000)
    expect(storedSnapshot?.memoryCommitPeakBytes).toBe(4_000_000_000)
    expect(context.runtime.db.select().from(filesystemSamples).get()?.label).toBe('System')
    const sample = context.runtime.db.select().from(networkInterfaceSamples).get()
    expect(sample?.displayName).toBe('Ethernet')
    expect(sample?.description).toBe('Intel Ethernet Adapter')
    expect(sample?.mac).toBe('00:11:22:33:44:55')
    expect(sample?.mtu).toBe(1500)
    const iface = context.runtime.db.select().from(networkInterfaces).get()
    expect(iface?.displayName).toBe('Ethernet')
    expect(iface?.mtu).toBe(1500)
    const bundle = latestSnapshotBundle(context.runtime.db, enrolled.machineId)
    expect(bundle?.snapshot.memoryCommitUsedBytes).toBe(3_000_000_000)
    expect(bundle?.filesystems[0]?.label).toBe('System')
    expect(bundle?.network[0]?.displayName).toBe('Ethernet')
  })
})
