import { afterEach, describe, expect, test } from 'bun:test'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { closeDatabase, openDatabase } from '../packages/database/src/client.ts'
import { MIGRATIONS_FOLDER, runMigrations } from '../packages/database/src/migrate.ts'

interface JournalEntry {
  idx: number
  version: string
  when: number
  tag: string
  breakpoints: boolean
}

interface Journal {
  version: string
  dialect: string
  entries: JournalEntry[]
}

async function writePartialMigrations(destination: string, count: number): Promise<void> {
  const journal = JSON.parse(
    await readFile(path.join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8'),
  ) as Journal
  const entries = journal.entries.slice(0, count)
  await mkdir(path.join(destination, 'meta'), { recursive: true })
  for (const entry of entries) {
    await copyFile(
      path.join(MIGRATIONS_FOLDER, `${entry.tag}.sql`),
      path.join(destination, `${entry.tag}.sql`),
    )
  }
  await writeFile(
    path.join(destination, 'meta', '_journal.json'),
    JSON.stringify({ ...journal, entries }, null, 2),
  )
}

function migrationCount(sqlite: ReturnType<typeof openDatabase>['sqlite']): number {
  const row = sqlite.query('SELECT count(*) AS count FROM __drizzle_migrations').get() as {
    count: number
  }
  return row.count
}

describe('database migrations', () => {
  let directory: string | undefined

  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true })
    directory = undefined
  })

  test('upgrades a populated older schema without losing rows', async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'monitoring-migrations-'))
    const partial = path.join(directory, 'migrations')
    await writePartialMigrations(partial, 6)

    const handle = openDatabase(path.join(directory, 'upgrade.sqlite'))
    try {
      runMigrations(handle.db, partial)
      expect(migrationCount(handle.sqlite)).toBe(6)

      handle.sqlite.run('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)', [
        'general',
        JSON.stringify({ publicUrl: 'https://legacy.example.com' }),
        Date.now(),
      ])

      runMigrations(handle.db)
      expect(migrationCount(handle.sqlite)).toBe(13)

      const stored = handle.sqlite
        .query("SELECT value FROM app_settings WHERE key = 'general'")
        .get() as { value: string }
      expect(JSON.parse(stored.value).publicUrl).toBe('https://legacy.example.com')

      const integrity = handle.sqlite.query('PRAGMA integrity_check').get() as {
        integrity_check: string
      }
      expect(integrity.integrity_check).toBe('ok')

      runMigrations(handle.db)
      expect(migrationCount(handle.sqlite)).toBe(13)
    } finally {
      closeDatabase(handle)
    }
  })

  test('fresh migration applies every migration once', async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'monitoring-migrations-'))
    const handle = openDatabase(path.join(directory, 'fresh.sqlite'))
    try {
      runMigrations(handle.db)
      expect(migrationCount(handle.sqlite)).toBe(13)
      runMigrations(handle.db)
      expect(migrationCount(handle.sqlite)).toBe(13)
    } finally {
      closeDatabase(handle)
    }
  })
})
