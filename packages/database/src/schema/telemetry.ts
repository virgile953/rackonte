import { sql } from 'drizzle-orm'
import { index, integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
import { bool, json, ms, nowSql } from './_columns.ts'
import { machines } from './machines.ts'

export const telemetrySnapshots = sqliteTable(
  'telemetry_snapshots',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    machineId: text('machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    bootId: text('boot_id').notNull(),
    sequence: integer('sequence').notNull(),
    observedAt: ms('observed_at').notNull(),
    receivedAt: ms('received_at').notNull().default(nowSql),
    cpuPct: real('cpu_pct').notNull(),
    cpuUserPct: real('cpu_user_pct').notNull(),
    cpuSystemPct: real('cpu_system_pct').notNull(),
    cpuIowaitPct: real('cpu_iowait_pct').notNull(),
    cpuStealPct: real('cpu_steal_pct').notNull(),
    perCore: json<Array<number | null>>('per_core').notNull().default(sql`'[]'`),
    load1: real('load1'),
    load5: real('load5'),
    load15: real('load15'),
    memoryTotalBytes: integer('memory_total_bytes').notNull(),
    memoryUsedBytes: integer('memory_used_bytes').notNull(),
    memoryAvailableBytes: integer('memory_available_bytes').notNull(),
    memoryCachedBytes: integer('memory_cached_bytes'),
    swapTotalBytes: integer('swap_total_bytes').notNull(),
    swapUsedBytes: integer('swap_used_bytes').notNull(),
    memoryCommitUsedBytes: integer('memory_commit_used_bytes'),
    memoryCommitLimitBytes: integer('memory_commit_limit_bytes'),
    memoryCommitPeakBytes: integer('memory_commit_peak_bytes'),
    netRxBps: real('net_rx_bps'),
    netTxBps: real('net_tx_bps'),
    diskReadBps: real('disk_read_bps'),
    diskWriteBps: real('disk_write_bps'),
    storagePct: real('storage_pct'),
    storageUsedBytes: integer('storage_used_bytes'),
    storageTotalBytes: integer('storage_total_bytes'),
    temperatureMaxC: real('temperature_max_c'),
    uptimeSeconds: integer('uptime_seconds').notNull(),
    processCount: integer('process_count'),
    gpu: json<unknown[]>('gpu'),
  },
  (t) => [
    uniqueIndex('telemetry_session_seq_unique').on(t.machineId, t.sessionId, t.sequence),
    index('telemetry_machine_time_idx').on(t.machineId, t.observedAt),
    index('telemetry_received_idx').on(t.receivedAt),
  ],
)

export const filesystemSamples = sqliteTable(
  'filesystem_samples',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    machineId: text('machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    snapshotSequence: integer('snapshot_sequence').notNull(),
    observedAt: ms('observed_at').notNull(),
    mount: text('mount').notNull(),
    fsType: text('fs_type').notNull(),
    device: text('device').notNull(),
    label: text('label'),
    totalBytes: integer('total_bytes').notNull(),
    usedBytes: integer('used_bytes').notNull(),
    availableBytes: integer('available_bytes').notNull(),
    readOnly: bool('read_only').notNull().default(false),
  },
  (t) => [
    index('filesystem_machine_time_idx').on(t.machineId, t.observedAt),
    index('filesystem_machine_sequence_idx').on(t.machineId, t.snapshotSequence),
  ],
)

export const diskIoSamples = sqliteTable(
  'disk_io_samples',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    machineId: text('machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    snapshotSequence: integer('snapshot_sequence').notNull(),
    observedAt: ms('observed_at').notNull(),
    device: text('device').notNull(),
    readBytes: integer('read_bytes').notNull(),
    writeBytes: integer('write_bytes').notNull(),
    readOps: integer('read_ops').notNull(),
    writeOps: integer('write_ops').notNull(),
    utilizationPct: real('utilization_pct'),
    latencyMs: real('latency_ms'),
    readBps: real('read_bps'),
    writeBps: real('write_bps'),
    readIops: real('read_iops'),
    writeIops: real('write_iops'),
    readLatencyMs: real('read_latency_ms'),
    writeLatencyMs: real('write_latency_ms'),
    queueLength: real('queue_length'),
  },
  (t) => [
    index('disk_io_machine_time_idx').on(t.machineId, t.observedAt),
    index('disk_io_machine_sequence_idx').on(t.machineId, t.snapshotSequence),
  ],
)

export const telemetryRollups = sqliteTable(
  'telemetry_rollups',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    machineId: text('machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    resolution: text('resolution').notNull(),
    bucketStart: ms('bucket_start').notNull(),
    sampleCount: integer('sample_count').notNull(),
    coverageMs: integer('coverage_ms').notNull(),
    cpuAvg: real('cpu_avg'),
    cpuMin: real('cpu_min'),
    cpuMax: real('cpu_max'),
    cpuLast: real('cpu_last'),
    memoryAvg: real('memory_avg'),
    memoryMin: real('memory_min'),
    memoryMax: real('memory_max'),
    memoryLast: real('memory_last'),
    storageAvg: real('storage_avg'),
    storageMax: real('storage_max'),
    netRxAvg: real('net_rx_avg'),
    netRxMax: real('net_rx_max'),
    netTxAvg: real('net_tx_avg'),
    netTxMax: real('net_tx_max'),
    diskReadAvg: real('disk_read_avg'),
    diskWriteAvg: real('disk_write_avg'),
    temperatureAvg: real('temperature_avg'),
    temperatureMax: real('temperature_max'),
  },
  (t) => [
    uniqueIndex('rollups_machine_res_bucket_unique').on(t.machineId, t.resolution, t.bucketStart),
    index('rollups_bucket_idx').on(t.resolution, t.bucketStart),
  ],
)

export const aggregationState = sqliteTable('aggregation_state', {
  key: text('key').primaryKey(),
  lastBucketStart: ms('last_bucket_start').notNull().default(0),
  updatedAt: ms('updated_at').notNull().default(nowSql),
})
