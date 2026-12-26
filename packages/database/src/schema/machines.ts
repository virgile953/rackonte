import { sql } from 'drizzle-orm'
import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core'
import { bool, json, ms, nowSql } from './_columns.ts'

export const machines = sqliteTable(
  'machines',
  {
    id: text('id').primaryKey(),
    displayName: text('display_name').notNull(),
    hostname: text('hostname').notNull().default(''),
    status: text('status').notNull().default('pending'),
    category: text('category').notNull().default('other'),
    availabilityPolicy: text('availability_policy').notNull().default('on-demand'),
    provider: text('provider'),
    tags: json<string[]>('tags').notNull().default(sql`'[]'`),
    notes: text('notes'),
    os: text('os'),
    osVersion: text('os_version'),
    platform: text('platform'),
    kernel: text('kernel'),
    architecture: text('architecture'),
    agentVersion: text('agent_version'),
    protocolVersion: integer('protocol_version'),
    bootId: text('boot_id'),
    sessionId: text('session_id'),
    firstSeenAt: ms('first_seen_at'),
    lastSeenAt: ms('last_seen_at'),
    lastHeartbeatAt: ms('last_heartbeat_at'),
    lastObservationAt: ms('last_observation_at'),
    lastStatusChangeAt: ms('last_status_change_at'),
    uptimeSeconds: integer('uptime_seconds'),
    cpuPct: real('cpu_pct'),
    cpuCores: integer('cpu_cores'),
    memoryPct: real('memory_pct'),
    memoryUsedBytes: integer('memory_used_bytes'),
    memoryTotalBytes: integer('memory_total_bytes'),
    storagePct: real('storage_pct'),
    storageUsedBytes: integer('storage_used_bytes'),
    storageTotalBytes: integer('storage_total_bytes'),
    netRxBps: real('net_rx_bps'),
    netTxBps: real('net_tx_bps'),
    ipAddresses: json<string[]>('ip_addresses').notNull().default(sql`'[]'`),
    tailscaleDnsName: text('tailscale_dns_name'),
    monitoringEnabled: bool('monitoring_enabled').notNull().default(true),
    maintenanceUntil: ms('maintenance_until'),
    incidentsMuted: bool('incidents_muted').notNull().default(false),
    unreachableAfterSeconds: integer('unreachable_after_seconds').notNull().default(20),
    offlineAfterSeconds: integer('offline_after_seconds').notNull().default(60),
    incidentGraceSeconds: integer('incident_grace_seconds').notNull().default(120),
    agentUpdateAvailable: bool('agent_update_available').notNull().default(false),
    agentPreviousVersion: text('agent_previous_version'),
    simulated: bool('simulated').notNull().default(false),
    enrollmentMethod: text('enrollment_method').notNull().default('manual'),
    sshHost: text('ssh_host'),
    sshPort: integer('ssh_port').default(22),
    sshUsername: text('ssh_username'),
    sshCredentialRef: text('ssh_credential_ref'),
    sshHostKeyFingerprint: text('ssh_host_key_fingerprint'),
    tailscaleHostname: text('tailscale_hostname'),
    hostKeyStatus: text('host_key_status').notNull().default('unknown'),
    managementEnabled: bool('management_enabled').notNull().default(false),
    managementNetwork: text('management_network'),
    passwordlessSudo: bool('passwordless_sudo'),
    sshLastCheckedAt: ms('ssh_last_checked_at'),
    sshLastSuccessAt: ms('ssh_last_success_at'),
    managementCapabilities: json<Record<string, unknown> | null>('management_capabilities'),
    capabilities: json<string[]>('capabilities').notNull().default(sql`'[]'`),
    createdBy: text('created_by'),
    createdAt: ms('created_at').notNull().default(nowSql),
    updatedAt: ms('updated_at').notNull().default(nowSql),
  },
  (t) => [
    index('machines_status_idx').on(t.status),
    index('machines_provider_idx').on(t.provider),
    index('machines_last_seen_idx').on(t.lastSeenAt),
    index('machines_category_idx').on(t.category),
  ],
)

export const machineCredentials = sqliteTable(
  'machine_credentials',
  {
    id: text('id').primaryKey(),
    machineId: text('machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    prefix: text('prefix').notNull(),
    label: text('label').notNull().default('agent'),
    createdAt: ms('created_at').notNull().default(nowSql),
    lastUsedAt: ms('last_used_at'),
    revokedAt: ms('revoked_at'),
    revokedReason: text('revoked_reason'),
  },
  (t) => [
    uniqueIndex('machine_credentials_hash_unique').on(t.tokenHash),
    index('machine_credentials_machine_idx').on(t.machineId),
  ],
)

export const enrollmentTokens = sqliteTable(
  'enrollment_tokens',
  {
    id: text('id').primaryKey(),
    tokenHash: text('token_hash').notNull(),
    prefix: text('prefix').notNull(),
    label: text('label').notNull().default('manual enrollment'),
    createdAt: ms('created_at').notNull().default(nowSql),
    expiresAt: ms('expires_at').notNull(),
    usedAt: ms('used_at'),
    usedByMachineId: text('used_by_machine_id').references(() => machines.id, {
      onDelete: 'set null',
    }),
    machineId: text('machine_id').references(() => machines.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull().default('enroll'),
    createdBy: text('created_by'),
    autoApprove: bool('auto_approve').notNull().default(true),
  },
  (t) => [
    uniqueIndex('enrollment_tokens_hash_unique').on(t.tokenHash),
    index('enrollment_tokens_expiry_idx').on(t.expiresAt),
  ],
)

export const machineInventory = sqliteTable(
  'machine_inventory',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    machineId: text('machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    collectedAt: ms('collected_at').notNull(),
    hardware: json<Record<string, unknown>>('hardware').notNull(),
    system: json<Record<string, unknown>>('system').notNull(),
    tailscale: json<Record<string, unknown> | null>('tailscale'),
    receivedAt: ms('received_at').notNull().default(nowSql),
  },
  (t) => [index('machine_inventory_machine_time_idx').on(t.machineId, t.collectedAt)],
)

export const machineCollectors = sqliteTable(
  'machine_collectors',
  {
    machineId: text('machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    available: bool('available').notNull().default(false),
    supported: bool('supported').notNull().default(true),
    reason: text('reason'),
    detail: text('detail'),
    lastSuccessAt: ms('last_success_at'),
    lastErrorAt: ms('last_error_at'),
    lastError: text('last_error'),
    updatedAt: ms('updated_at').notNull().default(nowSql),
  },
  (t) => [primaryKey({ columns: [t.machineId, t.key] })],
)

export const machineUpdates = sqliteTable('machine_updates', {
  machineId: text('machine_id')
    .primaryKey()
    .references(() => machines.id, { onDelete: 'cascade' }),
  pendingCount: integer('pending_count'),
  securityCount: integer('security_count'),
  rebootRequired: bool('reboot_required'),
  detail: text('detail'),
  checkedAt: ms('checked_at').notNull(),
  updatedAt: ms('updated_at').notNull().default(nowSql),
})

export const agentSessions = sqliteTable(
  'agent_sessions',
  {
    id: text('id').primaryKey(),
    machineId: text('machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    bootId: text('boot_id').notNull(),
    agentVersion: text('agent_version').notNull(),
    protocolVersion: integer('protocol_version').notNull(),
    startedAt: ms('started_at').notNull(),
    lastSeenAt: ms('last_seen_at').notNull(),
    endedAt: ms('ended_at'),
    endReason: text('end_reason'),
    lastSequence: integer('last_sequence').notNull().default(0),
  },
  (t) => [
    uniqueIndex('agent_sessions_session_unique').on(t.sessionId),
    index('agent_sessions_machine_idx').on(t.machineId, t.startedAt),
  ],
)

export const availabilityEvents = sqliteTable(
  'availability_events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    machineId: text('machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    fromStatus: text('from_status'),
    toStatus: text('to_status'),
    at: ms('at').notNull().default(nowSql),
    details: json<Record<string, unknown> | null>('details'),
  },
  (t) => [index('availability_events_machine_time_idx').on(t.machineId, t.at)],
)

export const machineActionAllowlist = sqliteTable(
  'machine_action_allowlist',
  {
    id: text('id').primaryKey(),
    machineId: text('machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    target: text('target').notNull(),
    enabled: bool('enabled').notNull().default(true),
    config: json<Record<string, unknown>>('config').notNull().default(sql`'{}'`),
    createdBy: text('created_by'),
    createdAt: ms('created_at').notNull().default(nowSql),
    updatedAt: ms('updated_at').notNull().default(nowSql),
  },
  (t) => [uniqueIndex('machine_action_target_unique').on(t.machineId, t.kind, t.target)],
)

export const wolTargets = sqliteTable('wol_targets', {
  machineId: text('machine_id')
    .primaryKey()
    .references(() => machines.id, { onDelete: 'cascade' }),
  macAddress: text('mac_address').notNull(),
  broadcastAddress: text('broadcast_address').notNull(),
  network: text('network').notNull().default('lan'),
  relayMachineId: text('relay_machine_id').references(() => machines.id, { onDelete: 'set null' }),
  verifyTimeoutSeconds: integer('verify_timeout_seconds').notNull().default(180),
  enabled: bool('enabled').notNull().default(true),
  createdBy: text('created_by'),
  createdAt: ms('created_at').notNull().default(nowSql),
  updatedAt: ms('updated_at').notNull().default(nowSql),
})
