import type { AppDatabase } from '@monitoring/database'
import { aggregationState, telemetryRollups, telemetrySnapshots } from '@monitoring/database'
import type { Resolution } from '@monitoring/shared'
import { DAY, RESOLUTION_SECONDS } from '@monitoring/shared'
import { and, eq, gte, lt } from 'drizzle-orm'
import type { Logger } from '../logger.ts'

interface BucketAccumulator {
  machineId: string
  bucketStart: number
  sampleCount: number
  coverageMs: number
  cpuSum: number
  cpuMin: number
  cpuMax: number
  cpuLast: number
  memorySum: number
  memoryMin: number
  memoryMax: number
  memoryLast: number
  storageSum: number
  storageCount: number
  storageMax: number | null
  netRxSum: number
  netRxMax: number
  netTxSum: number
  netTxMax: number
  diskReadSum: number
  diskReadCount: number
  diskWriteSum: number
  diskWriteCount: number
  tempSum: number
  tempCount: number
  tempMax: number | null
}

export class AggregationService {
  private timer: ReturnType<typeof setInterval> | null = null
  private running = false

  constructor(
    private readonly db: AppDatabase,
    private readonly rawRetentionHours: number,
    private readonly logger: Logger,
  ) {}

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.run(), 60_000)
    this.timer.unref?.()
    setTimeout(() => void this.run(), 5_000).unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  watermark(resolution: Resolution): number {
    const row = this.db
      .select()
      .from(aggregationState)
      .where(eq(aggregationState.key, `rollup:${resolution}`))
      .get()
    return row?.lastBucketStart ?? 0
  }

  async run(now = Date.now()): Promise<{ processed: number }> {
    if (this.running) return { processed: 0 }
    this.running = true
    try {
      let processed = 0
      processed += await this.rollupMinutes(now)
      processed += await this.rollupFrom('15m', '1m', now)
      processed += await this.rollupFrom('1h', '15m', now)
      processed += await this.rollupFrom('1d', '1h', now)
      return { processed }
    } finally {
      this.running = false
    }
  }

  private async rollupMinutes(now: number): Promise<number> {
    const size = RESOLUTION_SECONDS['1m'] * 1000
    const cutoff = Math.floor(now / size) * size
    const state = this.watermark('1m')
    const retentionStart = Math.floor((now - this.rawRetentionHours * 3_600_000) / size) * size
    const from = state || retentionStart
    if (from >= cutoff) return 0
    // Bound work per invocation; the next tick continues where this one stopped.
    const maxBuckets = 2_880
    const to = Math.min(cutoff, from + maxBuckets * size)
    const rows = this.db
      .select({
        machineId: telemetrySnapshots.machineId,
        observedAt: telemetrySnapshots.observedAt,
        cpu: telemetrySnapshots.cpuPct,
        memory: telemetrySnapshots.memoryUsedBytes,
        memoryTotal: telemetrySnapshots.memoryTotalBytes,
        storage: telemetrySnapshots.storagePct,
        netRx: telemetrySnapshots.netRxBps,
        netTx: telemetrySnapshots.netTxBps,
        diskRead: telemetrySnapshots.diskReadBps,
        diskWrite: telemetrySnapshots.diskWriteBps,
        temperature: telemetrySnapshots.temperatureMaxC,
      })
      .from(telemetrySnapshots)
      .where(and(gte(telemetrySnapshots.observedAt, from), lt(telemetrySnapshots.observedAt, to)))
      .orderBy(telemetrySnapshots.machineId, telemetrySnapshots.observedAt)
      .all()
    const buckets = new Map<string, BucketAccumulator>()
    for (const row of rows) {
      const bucketStart = Math.floor(row.observedAt / size) * size
      const key = `${row.machineId}:${bucketStart}`
      const bucket =
        buckets.get(key) ??
        createBucket(
          row.machineId,
          bucketStart,
          row.cpu,
          row.memoryTotal > 0 ? (row.memory / row.memoryTotal) * 100 : 0,
        )
      accumulate(bucket, {
        cpu: row.cpu,
        memory: row.memoryTotal > 0 ? (row.memory / row.memoryTotal) * 100 : 0,
        storage: row.storage,
        netRx: row.netRx,
        netTx: row.netTx,
        diskRead: row.diskRead,
        diskWrite: row.diskWrite,
        temperature: row.temperature,
        sampleCount: 1,
        coverageMs: 5_000,
      })
      buckets.set(key, bucket)
    }
    const written = this.writeBuckets([...buckets.values()], '1m', Math.min(to, cutoff))
    this.logger.info('aggregation.1m', { buckets: written, from, to })
    return written
  }

  private async rollupFrom(target: Resolution, source: Resolution, now: number): Promise<number> {
    const size = RESOLUTION_SECONDS[target] * 1000
    const cutoff = Math.floor(now / size) * size
    const state = this.watermark(target)
    let from = state
    if (!from) {
      const oldest = this.db
        .select({ bucketStart: telemetryRollups.bucketStart })
        .from(telemetryRollups)
        .where(eq(telemetryRollups.resolution, source))
        .orderBy(telemetryRollups.bucketStart)
        .limit(1)
        .get()
      from = oldest?.bucketStart ?? cutoff
    }
    if (from >= cutoff) return 0
    const maxBuckets = target === '1d' ? 730 : 4_000
    const to = Math.min(cutoff, from + maxBuckets * size)
    const rows = this.db
      .select()
      .from(telemetryRollups)
      .where(
        and(
          eq(telemetryRollups.resolution, source),
          gte(telemetryRollups.bucketStart, from),
          lt(telemetryRollups.bucketStart, to),
        ),
      )
      .orderBy(telemetryRollups.machineId, telemetryRollups.bucketStart)
      .all()
    const buckets = new Map<string, BucketAccumulator>()
    for (const row of rows) {
      const bucketStart = Math.floor(row.bucketStart / size) * size
      const key = `${row.machineId}:${bucketStart}`
      const cpu = row.cpuAvg ?? 0
      const memory = row.memoryAvg ?? 0
      const bucket = buckets.get(key) ?? createBucket(row.machineId, bucketStart, cpu, memory)
      accumulate(bucket, {
        cpu,
        memory,
        storage: row.storageAvg,
        netRx: row.netRxAvg,
        netTx: row.netTxAvg,
        diskRead: row.diskReadAvg,
        diskWrite: row.diskWriteAvg,
        temperature: row.temperatureAvg,
        sampleCount: row.sampleCount,
        coverageMs: row.coverageMs,
      })
      bucket.cpuLast = row.cpuLast ?? row.cpuAvg ?? bucket.cpuLast
      bucket.memoryLast = row.memoryLast ?? row.memoryAvg ?? bucket.memoryLast
      buckets.set(key, bucket)
    }
    const written = this.writeBuckets([...buckets.values()], target, Math.min(to, cutoff))
    if (written > 0) this.logger.info(`aggregation.${target}`, { buckets: written, from, to })
    return written
  }

  private writeBuckets(
    buckets: BucketAccumulator[],
    resolution: Resolution,
    watermarkAt: number,
  ): number {
    if (!buckets.length) {
      this.setWatermark(resolution, watermarkAt)
      return 0
    }
    this.db.transaction((tx) => {
      for (const bucket of buckets) {
        const cpuAvg = bucket.cpuSum / bucket.sampleCount
        const memoryAvg = bucket.memorySum / bucket.sampleCount
        tx.insert(telemetryRollups)
          .values({
            machineId: bucket.machineId,
            resolution,
            bucketStart: bucket.bucketStart,
            sampleCount: bucket.sampleCount,
            coverageMs: bucket.coverageMs,
            cpuAvg,
            cpuMin: bucket.cpuMin,
            cpuMax: bucket.cpuMax,
            cpuLast: bucket.cpuLast,
            memoryAvg,
            memoryMin: bucket.memoryMin,
            memoryMax: bucket.memoryMax,
            memoryLast: bucket.memoryLast,
            storageAvg: bucket.storageCount ? bucket.storageSum / bucket.storageCount : null,
            storageMax: bucket.storageMax,
            netRxAvg: bucket.netRxSum / bucket.sampleCount,
            netRxMax: bucket.netRxMax,
            netTxAvg: bucket.netTxSum / bucket.sampleCount,
            netTxMax: bucket.netTxMax,
            diskReadAvg: bucket.diskReadCount ? bucket.diskReadSum / bucket.diskReadCount : null,
            diskWriteAvg: bucket.diskWriteCount
              ? bucket.diskWriteSum / bucket.diskWriteCount
              : null,
            temperatureAvg: bucket.tempCount ? bucket.tempSum / bucket.tempCount : null,
            temperatureMax: bucket.tempMax,
          })
          .onConflictDoUpdate({
            target: [
              telemetryRollups.machineId,
              telemetryRollups.resolution,
              telemetryRollups.bucketStart,
            ],
            set: {
              sampleCount: bucket.sampleCount,
              coverageMs: bucket.coverageMs,
              cpuAvg,
              cpuMin: bucket.cpuMin,
              cpuMax: bucket.cpuMax,
              cpuLast: bucket.cpuLast,
              memoryAvg,
              memoryMin: bucket.memoryMin,
              memoryMax: bucket.memoryMax,
              memoryLast: bucket.memoryLast,
              storageAvg: bucket.storageCount ? bucket.storageSum / bucket.storageCount : null,
              storageMax: bucket.storageMax,
              netRxAvg: bucket.netRxSum / bucket.sampleCount,
              netRxMax: bucket.netRxMax,
              netTxAvg: bucket.netTxSum / bucket.sampleCount,
              netTxMax: bucket.netTxMax,
              diskReadAvg: bucket.diskReadCount ? bucket.diskReadSum / bucket.diskReadCount : null,
              diskWriteAvg: bucket.diskWriteCount
                ? bucket.diskWriteSum / bucket.diskWriteCount
                : null,
              temperatureAvg: bucket.tempCount ? bucket.tempSum / bucket.tempCount : null,
              temperatureMax: bucket.tempMax,
            },
          })
          .run()
      }
      tx.insert(aggregationState)
        .values({
          key: `rollup:${resolution}`,
          lastBucketStart: watermarkAt,
          updatedAt: Date.now(),
        })
        .onConflictDoUpdate({
          target: aggregationState.key,
          set: { lastBucketStart: watermarkAt, updatedAt: Date.now() },
        })
        .run()
    })
    return buckets.length
  }

  private setWatermark(resolution: Resolution, value: number): void {
    this.db
      .insert(aggregationState)
      .values({
        key: `rollup:${resolution}`,
        lastBucketStart: value,
        updatedAt: Date.now(),
      })
      .onConflictDoUpdate({
        target: aggregationState.key,
        set: { lastBucketStart: value, updatedAt: Date.now() },
      })
      .run()
  }
}

function createBucket(
  machineId: string,
  bucketStart: number,
  cpu: number,
  memory: number,
): BucketAccumulator {
  return {
    machineId,
    bucketStart,
    sampleCount: 0,
    coverageMs: 0,
    cpuSum: 0,
    cpuMin: cpu,
    cpuMax: cpu,
    cpuLast: cpu,
    memorySum: 0,
    memoryMin: memory,
    memoryMax: memory,
    memoryLast: memory,
    storageSum: 0,
    storageCount: 0,
    storageMax: null,
    netRxSum: 0,
    netRxMax: 0,
    netTxSum: 0,
    netTxMax: 0,
    diskReadSum: 0,
    diskReadCount: 0,
    diskWriteSum: 0,
    diskWriteCount: 0,
    tempSum: 0,
    tempCount: 0,
    tempMax: null,
  }
}

function accumulate(
  bucket: BucketAccumulator,
  value: {
    cpu: number
    memory: number
    storage: number | null
    netRx: number | null
    netTx: number | null
    diskRead: number | null
    diskWrite: number | null
    temperature: number | null
    sampleCount: number
    coverageMs: number
  },
): void {
  const weight = Math.max(1, value.sampleCount)
  bucket.sampleCount += weight
  bucket.coverageMs += value.coverageMs
  bucket.cpuSum += value.cpu * weight
  bucket.cpuMin = Math.min(bucket.cpuMin, value.cpu)
  bucket.cpuMax = Math.max(bucket.cpuMax, value.cpu)
  bucket.memorySum += value.memory * weight
  bucket.memoryMin = Math.min(bucket.memoryMin, value.memory)
  bucket.memoryMax = Math.max(bucket.memoryMax, value.memory)
  bucket.memoryLast = value.memory
  bucket.cpuLast = value.cpu
  if (value.storage !== null && value.storage !== undefined) {
    bucket.storageSum += value.storage * weight
    bucket.storageCount += weight
    bucket.storageMax = Math.max(bucket.storageMax ?? 0, value.storage)
  }
  if (value.netRx !== null && value.netRx !== undefined) {
    bucket.netRxSum += value.netRx * weight
    bucket.netRxMax = Math.max(bucket.netRxMax, value.netRx)
  }
  if (value.netTx !== null && value.netTx !== undefined) {
    bucket.netTxSum += value.netTx * weight
    bucket.netTxMax = Math.max(bucket.netTxMax, value.netTx)
  }
  if (typeof value.diskRead === 'number' && Number.isFinite(value.diskRead)) {
    bucket.diskReadSum += value.diskRead * weight
    bucket.diskReadCount += weight
  }
  if (typeof value.diskWrite === 'number' && Number.isFinite(value.diskWrite)) {
    bucket.diskWriteSum += value.diskWrite * weight
    bucket.diskWriteCount += weight
  }
  if (value.temperature !== null && value.temperature !== undefined) {
    bucket.tempSum += value.temperature * weight
    bucket.tempCount += weight
    bucket.tempMax = Math.max(bucket.tempMax ?? 0, value.temperature)
  }
}

export function dayStart(timestamp: number): number {
  return Math.floor(timestamp / DAY) * DAY
}
