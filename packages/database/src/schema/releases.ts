import { sql } from 'drizzle-orm'
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
import { json, ms, nowSql } from './_columns.ts'

export const agentReleases = sqliteTable(
  'agent_releases',
  {
    id: text('id').primaryKey(),
    version: text('version').notNull(),
    arch: text('arch').notNull(),
    platform: text('platform').notNull().default('linux'),
    checksum: text('checksum').notNull(),
    sizeBytes: integer('size_bytes').notNull().default(0),
    protocolVersion: integer('protocol_version').notNull(),
    buildTimestamp: ms('build_timestamp').notNull(),
    notes: text('notes'),
    channel: text('channel').notNull().default('stable'),
    artifactPath: text('artifact_path').notNull(),
    manifest: text('manifest'),
    createdAt: ms('created_at').notNull().default(nowSql),
  },
  (t) => [
    uniqueIndex('agent_releases_version_platform_arch_unique').on(t.version, t.platform, t.arch),
  ],
)

export const rollouts = sqliteTable(
  'rollouts',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    status: text('status').notNull().default('running'),
    releaseId: text('release_id').references(() => agentReleases.id, { onDelete: 'set null' }),
    options: json<Record<string, unknown>>('options').notNull().default(sql`'{}'`),
    createdBy: text('created_by'),
    createdAt: ms('created_at').notNull().default(nowSql),
    startedAt: ms('started_at'),
    finishedAt: ms('finished_at'),
    updatedAt: ms('updated_at').notNull().default(nowSql),
  },
  (t) => [index('rollouts_status_idx').on(t.status, t.createdAt)],
)
