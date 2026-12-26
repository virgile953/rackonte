import { afterEach, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { latestSnapshotBundle } from '../apps/server/src/services/telemetry/history-reads.ts'
import { telemetryRollups, telemetrySnapshots } from '../packages/database/src/index.ts'
import type { TelemetrySnapshot } from '../packages/protocol/src/index.ts'
import { createTestContext, enrollMachine, snapshot, type TestContext } from './helpers.ts'

function disk(readBps: number | null, writeBps: number | null): TelemetrySnapshot['disks'][number] {
  return {
    device: 'sda',
    readBytes: 1,
    writeBytes: 1,
    readOps: 1,
    writeOps: 1,
    readBps,
    writeBps,
    utilizationPct: null,
    latencyMs: null,
  }
}

describe('telemetry rollup disk rate aggregation', () => {
  let context: TestContext
  afterEach(() => context?.close())

  test('averages disk rates over available samples only and preserves null when unavailable', async () => {
    context = createTestContext()
    const enrolled = enrollMachine(context)
    const base = Math.floor(Date.now() / 900_000) * 900_000 - 900_000
    const receivedAt = Date.now()
    const ctx = {
      machineId: enrolled.machineId,
      bootId: 'boot-rollup',
      sessionId: 'session-rollup',
      receivedAt,
      currentSessionId: null,
    }
    const ingest = (
      sequence: number,
      offsetMs: number,
      read: number | null,
      write: number | null,
    ) =>
      context.services.telemetry.ingest(
        ctx,
        sequence,
        base + offsetMs,
        snapshot({ disks: [disk(read, write)] }),
      )
    ingest(1, 1_000, null, null)
    ingest(2, 2_000, 100, 50)
    ingest(3, 3_000, 300, 150)
    ingest(4, 61_000, null, null)
    ingest(5, 62_000, null, 50)
    ingest(6, 121_000, null, null)

    const rawRows = context.runtime.db
      .select()
      .from(telemetrySnapshots)
      .where(eq(telemetrySnapshots.machineId, enrolled.machineId))
      .all()
      .sort((left, right) => left.sequence - right.sequence)
    expect(rawRows.map((row) => [row.sequence, row.diskReadBps, row.diskWriteBps])).toEqual([
      [1, null, null],
      [2, 100, 50],
      [3, 300, 150],
      [4, null, null],
      [5, null, 50],
      [6, null, null],
    ])
    const bundle = latestSnapshotBundle(context.runtime.db, enrolled.machineId)
    expect(bundle?.disks[0]?.readBps).toBeNull()
    expect(bundle?.disks[0]?.writeBps).toBeNull()

    await context.services.aggregation.run(Date.now())
    const rollups = context.runtime.db
      .select()
      .from(telemetryRollups)
      .where(eq(telemetryRollups.machineId, enrolled.machineId))
      .all()
    const minute = (bucketStart: number) =>
      rollups.find((row) => row.resolution === '1m' && row.bucketStart === bucketStart)
    expect(minute(base)).toMatchObject({
      sampleCount: 3,
      diskReadAvg: 200,
      diskWriteAvg: 100,
    })
    expect(minute(base + 60_000)).toMatchObject({
      sampleCount: 2,
      diskReadAvg: null,
      diskWriteAvg: 50,
    })
    expect(minute(base + 120_000)).toMatchObject({
      sampleCount: 1,
      diskReadAvg: null,
      diskWriteAvg: null,
    })
    const rollup15m = rollups.find((row) => row.resolution === '15m' && row.bucketStart === base)
    expect(rollup15m).toMatchObject({
      diskReadAvg: 200,
      diskWriteAvg: 80,
    })
  })
})
