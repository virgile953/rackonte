import { sql } from 'drizzle-orm'
import { index, integer, primaryKey, real, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { bool, json, ms, nowSql } from './_columns.ts'
import { machines } from './machines.ts'

export const networkInterfaceSamples = sqliteTable(
  'network_interface_samples',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    machineId: text('machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    snapshotSequence: integer('snapshot_sequence').notNull(),
    observedAt: ms('observed_at').notNull(),
    interface: text('interface').notNull(),
    rxBytes: integer('rx_bytes').notNull(),
    txBytes: integer('tx_bytes').notNull(),
    rxPackets: integer('rx_packets').notNull(),
    txPackets: integer('tx_packets').notNull(),
    rxErrors: integer('rx_errors').notNull(),
    txErrors: integer('tx_errors').notNull(),
    rxDropped: integer('rx_dropped').notNull(),
    txDropped: integer('tx_dropped').notNull(),
    rxBps: real('rx_bps'),
    txBps: real('tx_bps'),
    classification: text('classification').notNull().default('unknown'),
    displayName: text('display_name'),
    description: text('description'),
    mac: text('mac'),
    mtu: integer('mtu'),
  },
  (t) => [
    index('network_sample_machine_time_idx').on(t.machineId, t.observedAt),
    index('network_sample_iface_idx').on(t.machineId, t.interface, t.observedAt),
    index('network_sample_machine_sequence_idx').on(t.machineId, t.snapshotSequence),
  ],
)

export const networkInterfaces = sqliteTable(
  'network_interfaces',
  {
    machineId: text('machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    classification: text('classification').notNull().default('unknown'),
    addresses: json<string[]>('addresses').notNull().default(sql`'[]'`),
    displayName: text('display_name'),
    description: text('description'),
    mac: text('mac'),
    mtu: integer('mtu'),
    speedMbps: real('speed_mbps'),
    linkUp: bool('link_up'),
    monitored: bool('monitored').notNull().default(true),
    accounting: bool('accounting').notNull().default(false),
    lastSeenAt: ms('last_seen_at'),
  },
  (t) => [primaryKey({ columns: [t.machineId, t.name] })],
)

export const networkState = sqliteTable(
  'network_state',
  {
    machineId: text('machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    interface: text('interface').notNull(),
    lastRxBytes: integer('last_rx_bytes').notNull(),
    lastTxBytes: integer('last_tx_bytes').notNull(),
    lastRxPackets: integer('last_rx_packets').notNull(),
    lastTxPackets: integer('last_tx_packets').notNull(),
    lastObservedAt: ms('last_observed_at').notNull(),
    lastBootId: text('last_boot_id').notNull(),
    lastSessionId: text('last_session_id').notNull(),
    resets: integer('resets').notNull().default(0),
    updatedAt: ms('updated_at').notNull().default(nowSql),
  },
  (t) => [primaryKey({ columns: [t.machineId, t.interface] })],
)

export const networkUsageHourly = sqliteTable(
  'network_usage_hourly',
  {
    machineId: text('machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    interface: text('interface').notNull(),
    bucketStart: ms('bucket_start').notNull(),
    rxBytes: integer('rx_bytes').notNull().default(0),
    txBytes: integer('tx_bytes').notNull().default(0),
    rxPackets: integer('rx_packets').notNull().default(0),
    txPackets: integer('tx_packets').notNull().default(0),
    coverageMs: integer('coverage_ms').notNull().default(0),
    sampleCount: integer('sample_count').notNull().default(0),
    incomplete: bool('incomplete').notNull().default(false),
    updatedAt: ms('updated_at').notNull().default(nowSql),
  },
  (t) => [
    primaryKey({ columns: [t.machineId, t.interface, t.bucketStart] }),
    index('network_hourly_bucket_idx').on(t.bucketStart),
  ],
)

export const networkUsageDaily = sqliteTable(
  'network_usage_daily',
  {
    machineId: text('machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    interface: text('interface').notNull(),
    dayStart: ms('day_start').notNull(),
    rxBytes: integer('rx_bytes').notNull().default(0),
    txBytes: integer('tx_bytes').notNull().default(0),
    coverageMs: integer('coverage_ms').notNull().default(0),
    incomplete: bool('incomplete').notNull().default(false),
    updatedAt: ms('updated_at').notNull().default(nowSql),
  },
  (t) => [
    primaryKey({ columns: [t.machineId, t.interface, t.dayStart] }),
    index('network_daily_day_idx').on(t.dayStart),
  ],
)

export const providerQuotaGroups = sqliteTable('provider_quota_groups', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  provider: text('provider').notNull().default('custom'),
  monthlyOutboundLimitBytes: integer('monthly_outbound_limit_bytes'),
  monthlyInboundLimitBytes: integer('monthly_inbound_limit_bytes'),
  resetDay: integer('reset_day').notNull().default(1),
  softThresholdPct: real('soft_threshold_pct').notNull().default(80),
  notes: text('notes'),
  createdAt: ms('created_at').notNull().default(nowSql),
  updatedAt: ms('updated_at').notNull().default(nowSql),
})

export const providerQuotaMembers = sqliteTable(
  'provider_quota_members',
  {
    groupId: text('group_id')
      .notNull()
      .references(() => providerQuotaGroups.id, { onDelete: 'cascade' }),
    machineId: text('machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.groupId, t.machineId] })],
)
