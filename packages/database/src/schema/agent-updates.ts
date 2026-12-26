import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { ms, nowSql } from './_columns.ts'
import { machines } from './machines.ts'
import { agentReleases } from './releases.ts'

export const agentUpdateJobs = sqliteTable(
  'agent_update_jobs',
  {
    id: text('id').primaryKey(),
    machineId: text('machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    releaseId: text('release_id')
      .notNull()
      .references(() => agentReleases.id, { onDelete: 'restrict' }),
    version: text('version').notNull(),
    previousVersion: text('previous_version'),
    operation: text('operation').notNull().default('update'),
    platform: text('platform').notNull().default('windows'),
    arch: text('arch').notNull().default('amd64'),
    checksum: text('checksum').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    state: text('state').notNull().default('pending'),
    detail: text('detail'),
    commandId: text('command_id'),
    requestedBy: text('requested_by'),
    downloadExpiresAt: ms('download_expires_at').notNull(),
    confirmedAt: ms('confirmed_at'),
    createdAt: ms('created_at').notNull().default(nowSql),
    updatedAt: ms('updated_at').notNull().default(nowSql),
    completedAt: ms('completed_at'),
  },
  (t) => [
    index('agent_update_jobs_machine_idx').on(t.machineId, t.createdAt),
    index('agent_update_jobs_state_idx').on(t.state, t.createdAt),
    index('agent_update_jobs_command_idx').on(t.commandId),
  ],
)

export const agentUpdateTransitions = sqliteTable(
  'agent_update_transitions',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    jobId: text('job_id')
      .notNull()
      .references(() => agentUpdateJobs.id, { onDelete: 'cascade' }),
    state: text('state').notNull(),
    detail: text('detail'),
    at: ms('at').notNull().default(nowSql),
  },
  (t) => [index('agent_update_transitions_job_idx').on(t.jobId, t.id)],
)

export const agentUpdateJobsTable = agentUpdateJobs
export type AgentUpdateJobRow = typeof agentUpdateJobs.$inferSelect
export const agentUpdateTransitionsTable = agentUpdateTransitions
