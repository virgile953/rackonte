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
      expect(migrationCount(handle.sqlite)).toBe(19)

      const stored = handle.sqlite
        .query("SELECT value FROM app_settings WHERE key = 'general'")
        .get() as { value: string }
      expect(JSON.parse(stored.value).publicUrl).toBe('https://legacy.example.com')

      const integrity = handle.sqlite.query('PRAGMA integrity_check').get() as {
        integrity_check: string
      }
      expect(integrity.integrity_check).toBe('ok')

      runMigrations(handle.db)
      expect(migrationCount(handle.sqlite)).toBe(19)
    } finally {
      closeDatabase(handle)
    }
  })

  test('0014 adds platform columns, defaults collected support and preserves releases', async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'monitoring-migrations-'))
    const partial = path.join(directory, 'migrations')
    await writePartialMigrations(partial, 14)
    const handle = openDatabase(path.join(directory, 'windows.sqlite'))
    try {
      runMigrations(handle.db, partial)
      expect(migrationCount(handle.sqlite)).toBe(14)
      handle.sqlite.run(
        'INSERT INTO agent_releases (id, version, arch, checksum, size_bytes, protocol_version, build_timestamp, artifact_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ['release-old', '0.8.0', 'amd64', 'a'.repeat(64), 10, 1, Date.now(), '/tmp/old-agent'],
      )
      handle.sqlite.run(
        "INSERT INTO machines (id, display_name, hostname, created_at, updated_at) VALUES ('machine-1', 'host', 'host', ?, ?)",
        [Date.now(), Date.now()],
      )
      handle.sqlite.run(
        "INSERT INTO machine_collectors (machine_id, key, available, updated_at) VALUES ('machine-1', 'cpu', 0, ?)",
        [Date.now()],
      )

      runMigrations(handle.db)
      expect(migrationCount(handle.sqlite)).toBe(19)
      const release = handle.sqlite
        .query('SELECT platform FROM agent_releases WHERE id = ?')
        .get('release-old') as { platform: string }
      expect(release.platform).toBe('linux')
      const machine = handle.sqlite
        .query('SELECT platform FROM machines WHERE id = ?')
        .get('machine-1') as { platform: string | null }
      expect(machine.platform).toBeNull()
      const collector = handle.sqlite
        .query('SELECT supported, reason FROM machine_collectors WHERE machine_id = ?')
        .get('machine-1') as { supported: number; reason: string | null }
      expect(collector.supported).toBe(1)
      expect(collector.reason).toBeNull()

      // New uniqueness permits the same version/arch on another platform but
      // still rejects duplicate entries within a platform.
      handle.sqlite.run(
        'INSERT INTO agent_releases (id, version, arch, platform, checksum, size_bytes, protocol_version, build_timestamp, artifact_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          'release-win',
          '0.8.0',
          'amd64',
          'windows',
          'b'.repeat(64),
          10,
          1,
          Date.now(),
          '/tmp/win.exe',
        ],
      )
      expect(() =>
        handle.sqlite.run(
          'INSERT INTO agent_releases (id, version, arch, platform, checksum, size_bytes, protocol_version, build_timestamp, artifact_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          ['release-dup', '0.8.0', 'amd64', 'linux', 'c'.repeat(64), 10, 1, Date.now(), '/tmp/old'],
        ),
      ).toThrow()
      const integrity = handle.sqlite.query('PRAGMA integrity_check').get() as {
        integrity_check: string
      }
      expect(integrity.integrity_check).toBe('ok')
    } finally {
      closeDatabase(handle)
    }
  })

  test('0015 adds durable agent update jobs and transitions preserving rows', async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'monitoring-migrations-'))
    const partial = path.join(directory, 'migrations')
    await writePartialMigrations(partial, 15)
    const handle = openDatabase(path.join(directory, 'agent-updates.sqlite'))
    try {
      runMigrations(handle.db, partial)
      expect(migrationCount(handle.sqlite)).toBe(15)
      const now = Date.now()
      handle.sqlite.run(
        'INSERT INTO machines (id, display_name, hostname, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        ['machine-win', 'win', 'win', now, now],
      )
      handle.sqlite.run(
        'INSERT INTO agent_releases (id, version, arch, platform, checksum, size_bytes, protocol_version, build_timestamp, artifact_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ['release-win', '0.9.0', 'amd64', 'windows', 'a'.repeat(64), 10, 1, now, '/tmp/win.exe'],
      )
      runMigrations(handle.db)
      expect(migrationCount(handle.sqlite)).toBe(19)
      handle.sqlite.run(
        'INSERT INTO agent_update_jobs (id, machine_id, release_id, version, operation, platform, arch, checksum, size_bytes, state, download_expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          'job-1',
          'machine-win',
          'release-win',
          '0.9.0',
          'update',
          'windows',
          'amd64',
          'b'.repeat(64),
          10,
          'pending',
          now + 60_000,
          now,
          now,
        ],
      )
      handle.sqlite.run(
        'INSERT INTO agent_update_transitions (job_id, state, detail, at) VALUES (?, ?, ?, ?)',
        ['job-1', 'pending', 'queued', now],
      )
      const job = handle.sqlite
        .query('SELECT state, operation, platform, arch FROM agent_update_jobs WHERE id = ?')
        .get('job-1') as { state: string; operation: string; platform: string; arch: string }
      expect(job).toEqual({
        state: 'pending',
        operation: 'update',
        platform: 'windows',
        arch: 'amd64',
      })
      expect(
        (
          handle.sqlite.query('SELECT count(*) AS count FROM agent_update_transitions').get() as {
            count: number
          }
        ).count,
      ).toBe(1)
      // Machine deletion cascades durable update history.
      handle.sqlite.run('DELETE FROM machines WHERE id = ?', ['machine-win'])
      expect(
        (
          handle.sqlite.query('SELECT count(*) AS count FROM agent_update_jobs').get() as {
            count: number
          }
        ).count,
      ).toBe(0)
      expect(
        (
          handle.sqlite.query('SELECT count(*) AS count FROM agent_update_transitions').get() as {
            count: number
          }
        ).count,
      ).toBe(0)
      const integrity = handle.sqlite.query('PRAGMA integrity_check').get() as {
        integrity_check: string
      }
      expect(integrity.integrity_check).toBe('ok')
    } finally {
      closeDatabase(handle)
    }
  })

  test('0018 keys latency rollups by transport, preserving existing rows', async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'monitoring-migrations-'))
    const partial = path.join(directory, 'migrations')
    await writePartialMigrations(partial, 18)
    const handle = openDatabase(path.join(directory, 'latency.sqlite'))
    try {
      runMigrations(handle.db, partial)
      expect(migrationCount(handle.sqlite)).toBe(18)
      const now = Date.now()
      handle.sqlite.run(
        "INSERT INTO machines (id, display_name, hostname, created_at, updated_at) VALUES ('a', 'a', 'a', ?, ?)",
        [now, now],
      )
      handle.sqlite.run(
        "INSERT INTO machines (id, display_name, hostname, created_at, updated_at) VALUES ('b', 'b', 'b', ?, ?)",
        [now, now],
      )
      const insertRollup = handle.sqlite.prepare(
        `INSERT INTO latency_rollups (
          source_machine_id, target_machine_id, transport, method, resolution, bucket,
          min_rtt_ms, avg_rtt_ms, max_rtt_ms, probe_count, success_count, reachable_count,
          sample_count, coverage_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      insertRollup.run('a', 'b', 'lan', 'icmp', '5m', now, 1, 2, 3, 5, 5, 1, 1, 0)
      insertRollup.run('a', 'b', 'tailscale', 'tailscale', '5m', now, 4, 5, 6, 7, 7, 1, 1, 0)
      insertRollup.run('a', 'b', 'public', 'icmp', '5m', now + 300_000, 10, 20, 30, 9, 8, 0, 2, 100)
      // The old key omits transport and therefore rejects a second transport
      // for the same method/bucket.
      expect(() =>
        insertRollup.run('a', 'b', 'public', 'icmp', '5m', now, 7, 8, 9, 1, 1, 1, 1, 0),
      ).toThrow()

      const rowsBefore = handle.sqlite
        .query('SELECT * FROM latency_rollups ORDER BY transport, method, bucket')
        .all()
      runMigrations(handle.db)
      expect(migrationCount(handle.sqlite)).toBe(19)
      expect(
        handle.sqlite
          .query('SELECT * FROM latency_rollups ORDER BY transport, method, bucket')
          .all(),
      ).toEqual(rowsBefore)

      const primaryKeyColumns = (
        handle.sqlite.query("PRAGMA table_info('latency_rollups')").all() as Array<{
          name: string
          pk: number
        }>
      )
        .filter((column) => column.pk > 0)
        .sort((left, right) => left.pk - right.pk)
        .map((column) => column.name)
      expect(primaryKeyColumns).toEqual([
        'source_machine_id',
        'target_machine_id',
        'transport',
        'method',
        'resolution',
        'bucket',
      ])

      // Different transports now coexist for the same method/bucket, while
      // duplicate rows for the same transport remain rejected.
      insertRollup.run('a', 'b', 'public', 'icmp', '5m', now, 7, 8, 9, 1, 1, 1, 1, 0)
      expect(() =>
        insertRollup.run('a', 'b', 'public', 'icmp', '5m', now, 7, 8, 9, 1, 1, 1, 1, 0),
      ).toThrow()
      const icmpRows = handle.sqlite
        .query(
          "SELECT transport FROM latency_rollups WHERE source_machine_id = 'a' AND target_machine_id = 'b' AND method = 'icmp' AND resolution = '5m' AND bucket = ? ORDER BY transport",
        )
        .all(now) as Array<{ transport: string }>
      expect(icmpRows).toEqual([{ transport: 'lan' }, { transport: 'public' }])
      const indexes = handle.sqlite
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'latency_rollups' AND sql IS NOT NULL",
        )
        .all() as Array<{ name: string }>
      expect(indexes.map((index) => index.name)).toContain('latency_rollups_bucket_idx')
      expect(
        (
          handle.sqlite.query('PRAGMA integrity_check').get() as {
            integrity_check: string
          }
        ).integrity_check,
      ).toBe('ok')
      expect(handle.sqlite.query('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      closeDatabase(handle)
    }
  })

  test('journal timestamps are strictly increasing and not in the future', async () => {
    const journal = JSON.parse(
      await readFile(path.join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8'),
    ) as Journal
    expect(journal.entries.length).toBeGreaterThan(0)
    const now = Date.now()
    // Allow only small clock skew; future-dated entries let Drizzle skip new migrations.
    const clockSkewMarginMs = 60_000
    let previous = Number.NEGATIVE_INFINITY
    for (const entry of journal.entries) {
      expect(entry.when).toBeGreaterThan(previous)
      expect(entry.when).toBeLessThanOrEqual(now + clockSkewMarginMs)
      previous = entry.when
    }
  })

  test('fresh migration applies every migration once', async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'monitoring-migrations-'))
    const handle = openDatabase(path.join(directory, 'fresh.sqlite'))
    try {
      runMigrations(handle.db)
      expect(migrationCount(handle.sqlite)).toBe(19)
      runMigrations(handle.db)
      expect(migrationCount(handle.sqlite)).toBe(19)
    } finally {
      closeDatabase(handle)
    }
  })
})
