import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core'
import { bool, ms, nowSql } from './_columns.ts'
import { machines } from './machines.ts'

export const latencyTargets = sqliteTable(
  'latency_targets',
  {
    id: text('id').primaryKey(),
    sourceMachineId: text('source_machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    targetMachineId: text('target_machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    transport: text('transport').notNull(),
    address: text('address').notNull(),
    method: text('method').notNull(),
    port: integer('port'),
    enabled: bool('enabled').notNull().default(true),
    isDefault: bool('is_default').notNull().default(false),
    createdBy: text('created_by'),
    createdAt: ms('created_at').notNull().default(nowSql),
    updatedAt: ms('updated_at').notNull().default(nowSql),
  },
  (t) => [
    uniqueIndex('latency_targets_unique').on(
      t.sourceMachineId,
      t.targetMachineId,
      t.address,
      t.method,
    ),
    index('latency_targets_source_idx').on(t.sourceMachineId, t.enabled),
  ],
)

export const latencyMeasurements = sqliteTable(
  'latency_measurements',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    sourceMachineId: text('source_machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    targetMachineId: text('target_machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    transport: text('transport').notNull(),
    method: text('method').notNull(),
    address: text('address').notNull(),
    observedAt: ms('observed_at').notNull(),
    receivedAt: ms('received_at').notNull().default(nowSql),
    minRttMs: real('min_rtt_ms'),
    avgRttMs: real('avg_rtt_ms'),
    maxRttMs: real('max_rtt_ms'),
    jitterMs: real('jitter_ms'),
    packetLossPct: real('packet_loss_pct'),
    probeCount: integer('probe_count').notNull().default(0),
    successCount: integer('success_count').notNull().default(0),
    reachable: bool('reachable').notNull().default(false),
    directConnection: bool('direct_connection'),
    relayed: bool('relayed'),
    error: text('error'),
    sessionId: text('session_id'),
  },
  (t) => [
    uniqueIndex('latency_measurement_unique').on(
      t.sourceMachineId,
      t.targetMachineId,
      t.method,
      t.address,
      t.observedAt,
    ),
    index('latency_measurements_pair_idx').on(t.sourceMachineId, t.targetMachineId, t.observedAt),
    index('latency_measurements_time_idx').on(t.observedAt),
  ],
)

export const latencyCurrent = sqliteTable(
  'latency_current',
  {
    sourceMachineId: text('source_machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    targetMachineId: text('target_machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    transport: text('transport').notNull(),
    method: text('method').notNull(),
    address: text('address').notNull(),
    observedAt: ms('observed_at').notNull(),
    receivedAt: ms('received_at').notNull(),
    minRttMs: real('min_rtt_ms'),
    avgRttMs: real('avg_rtt_ms'),
    maxRttMs: real('max_rtt_ms'),
    jitterMs: real('jitter_ms'),
    packetLossPct: real('packet_loss_pct'),
    probeCount: integer('probe_count').notNull().default(0),
    successCount: integer('success_count').notNull().default(0),
    reachable: bool('reachable').notNull().default(false),
    directConnection: bool('direct_connection'),
    relayed: bool('relayed'),
    error: text('error'),
    lastSuccessAt: ms('last_success_at'),
    lastAttemptAt: ms('last_attempt_at'),
    updatedAt: ms('updated_at').notNull().default(nowSql),
  },
  (t) => [
    primaryKey({
      columns: [t.sourceMachineId, t.targetMachineId, t.method, t.address],
    }),
    index('latency_current_pair_idx').on(t.sourceMachineId, t.targetMachineId),
  ],
)

export const latencyRollups = sqliteTable(
  'latency_rollups',
  {
    sourceMachineId: text('source_machine_id').notNull(),
    targetMachineId: text('target_machine_id').notNull(),
    transport: text('transport').notNull(),
    method: text('method').notNull(),
    resolution: text('resolution').notNull(),
    bucket: ms('bucket').notNull(),
    minRttMs: real('min_rtt_ms'),
    avgRttMs: real('avg_rtt_ms'),
    maxRttMs: real('max_rtt_ms'),
    jitterMs: real('jitter_ms'),
    packetLossPct: real('packet_loss_pct'),
    probeCount: integer('probe_count').notNull().default(0),
    successCount: integer('success_count').notNull().default(0),
    reachableCount: integer('reachable_count').notNull().default(0),
    sampleCount: integer('sample_count').notNull().default(0),
    coverageMs: integer('coverage_ms').notNull().default(0),
  },
  (t) => [
    primaryKey({
      columns: [
        t.sourceMachineId,
        t.targetMachineId,
        t.transport,
        t.method,
        t.resolution,
        t.bucket,
      ],
    }),
    index('latency_rollups_bucket_idx').on(t.resolution, t.bucket),
  ],
)
