import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { ms, nowSql } from './_columns.ts'

export const backups = sqliteTable(
  'backups',
  {
    id: text('id').primaryKey(),
    path: text('path').notNull(),
    sizeBytes: integer('size_bytes').notNull().default(0),
    checksum: text('checksum').notNull().default(''),
    status: text('status').notNull().default('pending'),
    trigger: text('trigger').notNull().default('scheduled'),
    createdAt: ms('created_at').notNull().default(nowSql),
    verifiedAt: ms('verified_at'),
    error: text('error'),
    s3Key: text('s3_key'),
    s3Error: text('s3_error'),
  },
  (t) => [index('backups_time_idx').on(t.createdAt)],
)
