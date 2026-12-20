import { sql } from 'drizzle-orm'
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
import { bool, json, ms, nowSql } from './_columns.ts'
import { machines } from './machines.ts'
import { agentReleases } from './releases.ts'

export const provisioningJobs = sqliteTable(
  'provisioning_jobs',
  {
    id: text('id').primaryKey(),
    machineId: text('machine_id').references(() => machines.id, { onDelete: 'set null' }),
    type: text('type').notNull(),
    status: text('status').notNull().default('queued'),
    steps: json<unknown[]>('steps').notNull().default(sql`'[]'`),
    host: text('host'),
    port: integer('port'),
    username: text('username'),
    credentialRef: text('credential_ref'),
    hostKeyFingerprint: text('host_key_fingerprint'),
    releaseId: text('release_id').references(() => agentReleases.id, { onDelete: 'set null' }),
    previousReleaseId: text('previous_release_id'),
    action: text('action'),
    params: json<Record<string, unknown>>('params').notNull().default(sql`'{}'`),
    rolloutId: text('rollout_id'),
    deferredUntil: ms('deferred_until'),
    idempotencyKey: text('idempotency_key'),
    requestedBy: text('requested_by'),
    error: text('error'),
    output: text('output'),
    attempt: integer('attempt').notNull().default(0),
    cancelRequested: bool('cancel_requested').notNull().default(false),
    leaseUntil: ms('lease_until'),
    createdAt: ms('created_at').notNull().default(nowSql),
    startedAt: ms('started_at'),
    finishedAt: ms('finished_at'),
    updatedAt: ms('updated_at').notNull().default(nowSql),
  },
  (t) => [
    index('provisioning_jobs_status_idx').on(t.status, t.createdAt),
    index('provisioning_jobs_machine_idx').on(t.machineId, t.createdAt),
    index('provisioning_jobs_rollout_idx').on(t.rolloutId),
    uniqueIndex('provisioning_jobs_idempotency_unique').on(t.idempotencyKey),
  ],
)

export const sshHostKeys = sqliteTable(
  'ssh_host_keys',
  {
    host: text('host').notNull(),
    port: integer('port').notNull(),
    keyType: text('key_type').notNull(),
    fingerprint: text('fingerprint').notNull(),
    publicKey: text('public_key').notNull(),
    status: text('status').notNull().default('pending'),
    firstSeenAt: ms('first_seen_at').notNull().default(nowSql),
    approvedAt: ms('approved_at'),
    approvedBy: text('approved_by'),
  },
  (t) => [primaryKey({ columns: [t.host, t.port, t.keyType] })],
)

export const maintenanceSuppressions = sqliteTable(
  'maintenance_suppressions',
  {
    id: text('id').primaryKey(),
    machineId: text('machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    jobId: text('job_id').references(() => provisioningJobs.id, { onDelete: 'cascade' }),
    reason: text('reason').notNull(),
    until: ms('until').notNull(),
    createdAt: ms('created_at').notNull().default(nowSql),
    releasedAt: ms('released_at'),
  },
  (t) => [index('maintenance_suppressions_active_idx').on(t.machineId, t.until)],
)

export const provisioningKeys = sqliteTable('provisioning_keys', {
  name: text('name').primaryKey(),
  publicKey: text('public_key'),
  fingerprint: text('fingerprint'),
  keyType: text('key_type'),
  source: text('source').notNull().default('external'),
  fileModifiedAt: integer('file_modified_at'),
  createdAt: ms('created_at').notNull().default(nowSql),
  createdBy: text('created_by'),
  updatedAt: ms('updated_at').notNull().default(nowSql),
})
