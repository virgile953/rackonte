import { afterEach, describe, expect, test } from 'bun:test'
import { createApp } from '../apps/server/src/app.ts'
import type { Auth } from '../apps/server/src/auth/config.ts'
import { rollupLatency } from '../apps/server/src/services/latency/rollup.ts'
import { latencyMeasurements, latencyRollups } from '../packages/database/src/index.ts'
import { createTestContext, enrollMachine, type TestContext } from './helpers.ts'

function fakeAuth(): Auth {
  return {
    api: {
      getSession: async () => ({
        user: {
          id: 'user-admin',
          name: 'admin',
          email: 'admin@example.com',
          role: 'admin',
          twoFactorEnabled: false,
        },
        session: {
          id: 'session-admin',
          userId: 'user-admin',
          createdAt: new Date(Date.now() - 1000),
          updatedAt: new Date(Date.now() - 1000),
          expiresAt: new Date(Date.now() + 3_600_000),
          token: 'token',
        },
      }),
    },
    handler: async () => new Response(null, { status: 404 }),
  } as unknown as Auth
}

describe('latency rollups by transport', () => {
  let context: TestContext
  afterEach(() => context?.close())

  test('keeps LAN and public rollups separate, updates the same transport, and returns both in history', async () => {
    context = createTestContext()
    const source = enrollMachine(context)
    const target = enrollMachine(context)
    // Aligned to the 5m and 1h rollup buckets while remaining safely in the past
    // for all rollup lookback windows used below.
    const bucket = 1_800_000_000_000
    const observedAt = bucket + 10_000

    const insertMeasurement = (input: {
      transport: 'lan' | 'public'
      address: string
      observedAt: number
      avgRttMs: number
      minRttMs: number
      maxRttMs: number
      probeCount?: number
      successCount?: number
      reachable?: boolean
    }) => {
      context.runtime.db
        .insert(latencyMeasurements)
        .values({
          sourceMachineId: source.machineId,
          targetMachineId: target.machineId,
          transport: input.transport,
          method: 'icmp',
          address: input.address,
          observedAt: input.observedAt,
          receivedAt: input.observedAt,
          minRttMs: input.minRttMs,
          avgRttMs: input.avgRttMs,
          maxRttMs: input.maxRttMs,
          jitterMs: 0.5,
          packetLossPct: 0,
          probeCount: input.probeCount ?? 5,
          successCount: input.successCount ?? 5,
          reachable: input.reachable ?? true,
          directConnection: true,
          relayed: false,
          error: null,
          sessionId: 'session-1',
        })
        .run()
    }

    const insertLan = () =>
      insertMeasurement({
        transport: 'lan',
        address: '192.168.1.50',
        observedAt,
        avgRttMs: 2,
        minRttMs: 1,
        maxRttMs: 3,
      })
    const insertPublic = (at: number, avgRttMs: number, reachable = true) =>
      insertMeasurement({
        transport: 'public',
        address: '203.0.113.10',
        observedAt: at,
        avgRttMs,
        minRttMs: avgRttMs - 2,
        maxRttMs: avgRttMs + 5,
        reachable,
      })

    insertLan()
    insertPublic(observedAt + 1000, 20)
    const rollupNow = bucket + 60_000
    rollupLatency(context.runtime.sqlite, rollupNow)

    const firstRows = context.runtime.db.select().from(latencyRollups).all()
    const fiveMinute = firstRows.filter((row) => row.resolution === '5m')
    expect(fiveMinute).toHaveLength(2)
    expect(fiveMinute.map((row) => row.transport).sort()).toEqual(['lan', 'public'])
    expect(fiveMinute.find((row) => row.transport === 'lan')).toMatchObject({
      method: 'icmp',
      bucket,
      minRttMs: 1,
      avgRttMs: 2,
      maxRttMs: 3,
      probeCount: 5,
      successCount: 5,
      reachableCount: 1,
      sampleCount: 1,
    })
    expect(fiveMinute.find((row) => row.transport === 'public')).toMatchObject({
      method: 'icmp',
      bucket,
      avgRttMs: 20,
      probeCount: 5,
      reachableCount: 1,
      sampleCount: 1,
    })
    for (const resolution of ['1h', '1d']) {
      const rows = firstRows.filter((row) => row.resolution === resolution)
      expect(rows).toHaveLength(2)
      expect(rows.map((row) => row.transport).sort()).toEqual(['lan', 'public'])
    }

    // A second measurement for the same transport/method/bucket updates that
    // transport's row in place without touching or duplicating the LAN row.
    insertPublic(observedAt + 2000, 30, false)
    rollupLatency(context.runtime.sqlite, rollupNow + 1000)
    const secondRows = context.runtime.db.select().from(latencyRollups).all()
    const secondFiveMinute = secondRows.filter((row) => row.resolution === '5m')
    expect(secondFiveMinute).toHaveLength(2)
    const lanRow = secondFiveMinute.find((row) => row.transport === 'lan')
    const publicRow = secondFiveMinute.find((row) => row.transport === 'public')
    expect(lanRow).toMatchObject({
      avgRttMs: 2,
      probeCount: 5,
      successCount: 5,
      reachableCount: 1,
      sampleCount: 1,
    })
    expect(publicRow).toMatchObject({
      avgRttMs: 25,
      probeCount: 10,
      successCount: 10,
      reachableCount: 1,
      sampleCount: 2,
      coverageMs: 1000,
    })
    for (const resolution of ['1h', '1d']) {
      const rows = secondRows.filter((row) => row.resolution === resolution)
      expect(rows).toHaveLength(2)
      expect(rows.map((row) => row.transport).sort()).toEqual(['lan', 'public'])
    }

    const allHistory = context.services.latency.history({
      sourceMachineId: source.machineId,
      targetMachineId: target.machineId,
      from: bucket,
      to: bucket + 300_000,
      resolution: '5m',
    })
    expect(allHistory.points).toHaveLength(2)
    expect(allHistory.transport).toBe('all')

    const lanHistory = context.services.latency.history({
      sourceMachineId: source.machineId,
      targetMachineId: target.machineId,
      transport: 'lan',
      method: 'icmp',
      from: bucket,
      to: bucket + 300_000,
      resolution: '5m',
    })
    expect(lanHistory.points).toEqual([
      {
        t: bucket,
        min: 1,
        avg: 2,
        max: 3,
        jitter: 0.5,
        loss: 0,
        probes: 5,
        success: 5,
        reachable: true,
      },
    ])

    const publicHistory = context.services.latency.history({
      sourceMachineId: source.machineId,
      targetMachineId: target.machineId,
      transport: 'public',
      method: 'icmp',
      from: bucket,
      to: bucket + 300_000,
      resolution: '5m',
    })
    expect(publicHistory.points).toEqual([
      {
        t: bucket,
        min: 18,
        avg: 25,
        max: 35,
        jitter: 0.5,
        loss: 0,
        probes: 10,
        success: 10,
        reachable: true,
      },
    ])

    const app = createApp({
      config: { ...context.services.config, dashboardPublic: true },
      services: context.services,
      auth: fakeAuth(),
      logger: context.services.logger,
    })
    const query = new URLSearchParams({
      sourceMachineId: source.machineId,
      targetMachineId: target.machineId,
      from: String(bucket),
      to: String(bucket + 300_000),
      resolution: '5m',
    })
    const lanResponse = await app.request(
      `/api/v1/latency/history?${query.toString()}&transport=lan`,
    )
    expect(lanResponse.status).toBe(200)
    const lanBody = (await lanResponse.json()) as {
      transport: string
      points: Array<{ avg: number; probes: number }>
    }
    expect(lanBody.transport).toBe('lan')
    expect(lanBody.points).toHaveLength(1)
    expect(lanBody.points[0]).toMatchObject({ avg: 2, probes: 5 })

    const allResponse = await app.request(`/api/v1/latency/history?${query.toString()}`)
    expect(allResponse.status).toBe(200)
    const allBody = (await allResponse.json()) as { points: Array<{ avg: number }> }
    expect(allBody.points).toHaveLength(2)
    expect(allBody.points.map((point) => point.avg).sort((a, b) => a - b)).toEqual([2, 25])
  })
})
