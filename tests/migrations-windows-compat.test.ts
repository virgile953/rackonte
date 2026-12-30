import type { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import { EventBus } from '../apps/server/src/events.ts'
import { createLogger } from '../apps/server/src/logger.ts'
import { MachineService } from '../apps/server/src/services/machines.ts'
import { AgentReleaseService } from '../apps/server/src/services/releases.ts'
import { latestSnapshotBundle } from '../apps/server/src/services/telemetry/history-reads.ts'
import { TelemetryService } from '../apps/server/src/services/telemetry.ts'
import { closeDatabase, openDatabase } from '../packages/database/src/client.ts'
import { MIGRATIONS_FOLDER, runMigrations } from '../packages/database/src/migrate.ts'
import {
  agentReleases,
  agentUpdateJobs,
  agentUpdateTransitions,
  diskIoSamples,
  machineCollectors,
  telemetrySnapshots,
} from '../packages/database/src/schema.ts'
import { snapshot } from './helpers.ts'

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

interface TableSnapshot {
  columns: string[]
  rows: Array<Record<string, unknown>>
}

const PRE_PHASE_9_MIGRATION_COUNT = 14
const TOTAL_MIGRATION_COUNT = 20
const LEGACY_NOW = 1_790_000_000_000

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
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

function migrationCount(sqlite: Database): number {
  const row = sqlite.query('SELECT count(*) AS count FROM __drizzle_migrations').get() as {
    count: number
  }
  return row.count
}

function userTables(sqlite: Database): string[] {
  return (
    sqlite
      .query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '__drizzle_migrations' ORDER BY name",
      )
      .all() as Array<{ name: string }>
  ).map((row) => row.name)
}

function selectTableRows(
  sqlite: Database,
  table: string,
  columns: string[],
): Array<Record<string, unknown>> {
  const selectList = columns.map(quoteIdentifier).join(', ')
  return sqlite
    .query(`SELECT ${selectList} FROM ${quoteIdentifier(table)} ORDER BY rowid`)
    .all() as Array<Record<string, unknown>>
}

function snapshotTables(sqlite: Database): Record<string, TableSnapshot> {
  const tables: Record<string, TableSnapshot> = {}
  for (const table of userTables(sqlite)) {
    const columns = (
      sqlite.query(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as Array<{
        name: string
      }>
    ).map((row) => row.name)
    tables[table] = {
      columns,
      rows: selectTableRows(sqlite, table, columns),
    }
  }
  return tables
}

function schemaRows(sqlite: Database) {
  return (
    sqlite
      .query(
        "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name, tbl_name",
      )
      .all() as Array<{ type: string; name: string; tbl_name: string; sql: string | null }>
  ).map((row) => ({
    type: row.type,
    name: row.name,
    tbl_name: row.tbl_name,
    sql: row.sql?.replace(/\s+/g, ' ').trim() ?? null,
  }))
}

function migrationLedger(sqlite: Database) {
  return sqlite
    .query('SELECT hash, created_at FROM __drizzle_migrations ORDER BY id')
    .all() as Array<{ hash: string; created_at: number }>
}

function foreignKeyList(sqlite: Database, table: string) {
  return sqlite.query(`PRAGMA foreign_key_list(${quoteIdentifier(table)})`).all()
}

function schemaIndexes(sqlite: Database) {
  return sqlite
    .query(
      "SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name",
    )
    .all() as Array<{ name: string; tbl_name: string; sql: string }>
}

function schemaTriggers(sqlite: Database) {
  return sqlite
    .query("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
    .all()
}

function seedPrePhase9Database(sqlite: Database, now = LEGACY_NOW): void {
  const insertMachine = sqlite.prepare(
    `INSERT INTO machines (
      id, display_name, hostname, status, category, availability_policy, provider, tags, notes,
      os, os_version, kernel, architecture, agent_version, protocol_version, boot_id, session_id,
      first_seen_at, last_seen_at, last_heartbeat_at, last_observation_at, uptime_seconds,
      ip_addresses, monitoring_enabled, agent_previous_version, capabilities, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  insertMachine.run(
    'machine-linux-1',
    'linux-1',
    'linux-1',
    'online',
    'server',
    'always-online',
    'hetzner',
    JSON.stringify(['prod', 'linux']),
    'Legacy Linux machine',
    'Ubuntu',
    '24.04',
    '6.8.0',
    'x86_64',
    '0.7.4',
    1,
    'legacy-boot-1',
    'legacy-session-1',
    now - 200_000,
    now,
    now,
    now,
    86_400,
    JSON.stringify(['192.0.2.10']),
    1,
    null,
    JSON.stringify(['commands', 'latency', 'monitoring_config.v1']),
    now - 200_000,
    now,
  )
  insertMachine.run(
    'machine-linux-2',
    'linux-2',
    'linux-2',
    'offline',
    'server',
    'always-online',
    null,
    JSON.stringify(['staging']),
    null,
    'Debian GNU/Linux',
    '12',
    '6.1.0',
    'aarch64',
    '0.6.3',
    1,
    'legacy-boot-2',
    'legacy-session-2',
    now - 200_000,
    now - 50_000,
    now - 50_000,
    now - 50_000,
    7_200,
    JSON.stringify([]),
    1,
    '0.6.0',
    JSON.stringify(['commands']),
    now - 200_000,
    now - 50_000,
  )

  sqlite.run(
    'INSERT INTO machine_credentials (id, machine_id, token_hash, prefix, label, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ['cred-1', 'machine-linux-1', 'b'.repeat(64), 'mch_legacy1', 'agent', now, now],
  )
  sqlite.run(
    'INSERT INTO machine_credentials (id, machine_id, token_hash, prefix, label, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ['cred-2', 'machine-linux-2', 'e'.repeat(64), 'mch_legacy2', 'agent', now],
  )
  sqlite.run(
    `INSERT INTO enrollment_tokens (
      id, token_hash, prefix, label, created_at, expires_at, used_at, used_by_machine_id,
      kind, auto_approve
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'token-1',
      'c'.repeat(64),
      'enr_legacy',
      'legacy enrollment',
      now - 200_000,
      now + 200_000,
      now - 150_000,
      'machine-linux-1',
      'enroll',
      1,
    ],
  )

  sqlite.run('INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)', [
    'general',
    JSON.stringify({
      instanceName: 'Legacy Fleet',
      publicUrl: 'https://legacy.example.com',
      defaultTimezone: 'Europe/Paris',
      dashboardPublic: false,
    }),
    now,
    'admin',
  ])
  sqlite.run('INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)', [
    'monitoring',
    JSON.stringify({
      unreachableAfterSeconds: 30,
      offlineAfterSeconds: 90,
      incidentGraceSeconds: 240,
      agentOutdatedAfterDays: 45,
      simulatorEnabled: false,
    }),
    now,
    'admin',
  ])

  const defaultsSettings = {
    enabledCollectors: ['cpu', 'memory', 'filesystem', 'network', 'updates'],
    intervals: { cpu: 10, memory: 15 },
  }
  const profileSettings = { enabledCollectors: ['cpu', 'memory', 'filesystem', 'network'] }
  const machineOverrides = { intervals: { cpu: 5 } }
  const effectiveConfig = {
    enabledCollectors: ['cpu', 'memory', 'filesystem', 'network'],
    intervals: { cpu: 5, memory: 15 },
  }
  sqlite.run(
    'INSERT INTO agent_configuration_defaults (id, settings, version, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)',
    ['global', JSON.stringify(defaultsSettings), 3, now, 'admin'],
  )
  sqlite.run(
    `INSERT INTO agent_configuration_profiles (
      id, name, description, settings, version, created_at, created_by, updated_at, updated_by
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'profile-linux',
      'Linux baseline',
      'Legacy Linux monitoring profile',
      JSON.stringify(profileSettings),
      2,
      now - 100_000,
      'admin',
      now,
      'admin',
    ],
  )
  sqlite.run(
    `INSERT INTO agent_configuration_machines (
      machine_id, mode, profile_id, overrides, version, generation, desired_revision,
      desired_digest, desired_config, applied_revision, applied_generation, applied_digest,
      applied_config, applied_at, applied_status, reported_supported_collectors,
      reported_active_collectors, delivery_status, last_attempt_at, last_ack_at, retry_count,
      created_at, updated_at, updated_by
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'machine-linux-1',
      'managed',
      'profile-linux',
      JSON.stringify(machineOverrides),
      4,
      'gen-legacy-1',
      5,
      'digest-5',
      JSON.stringify(effectiveConfig),
      5,
      'gen-legacy-1',
      'digest-5',
      JSON.stringify(effectiveConfig),
      now,
      'applied',
      JSON.stringify(['cpu', 'memory', 'filesystem', 'network', 'updates']),
      JSON.stringify(['cpu', 'memory', 'filesystem', 'network']),
      'synchronized',
      now,
      now,
      0,
      now - 100_000,
      now,
      'admin',
    ],
  )
  sqlite.run(
    `INSERT INTO agent_configuration_revisions (
      machine_id, revision, generation, mode, digest, schema_version, effective_config,
      previous_revision, previous_digest, source, action, actor_type, actor_id, profile_id,
      reason, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'machine-linux-1',
      5,
      'gen-legacy-1',
      'managed',
      'digest-5',
      1,
      JSON.stringify(effectiveConfig),
      4,
      'digest-4',
      'machine',
      'apply',
      'user',
      'admin',
      'profile-linux',
      'legacy revision',
      now,
    ],
  )

  const insertCollector = sqlite.prepare(
    `INSERT INTO machine_collectors (
      machine_id, key, available, detail, last_success_at, last_error_at, last_error, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  insertCollector.run('machine-linux-1', 'cpu', 1, 'ok', now, null, null, now)
  insertCollector.run(
    'machine-linux-1',
    'memory',
    0,
    'stale reading',
    now - 5000,
    now,
    'timeout',
    now,
  )
  insertCollector.run('machine-linux-1', 'updates', 0, null, null, now, 'unavailable', now)

  sqlite.run(
    'INSERT INTO machine_inventory (machine_id, collected_at, hardware, system, tailscale, received_at) VALUES (?, ?, ?, ?, ?, ?)',
    [
      'machine-linux-1',
      now,
      JSON.stringify({ cpuModel: 'Legacy CPU', memoryTotalBytes: 16_000_000_000 }),
      JSON.stringify({ hostname: 'linux-1', os: 'Ubuntu' }),
      null,
      now,
    ],
  )
  sqlite.run(
    `INSERT INTO agent_sessions (
      id, machine_id, session_id, boot_id, agent_version, protocol_version, started_at,
      last_seen_at, last_sequence
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'session-row-1',
      'machine-linux-1',
      'legacy-session-1',
      'legacy-boot-1',
      '0.7.4',
      1,
      now - 86_400_000,
      now,
      11,
    ],
  )
  sqlite.run(
    `INSERT INTO availability_events (machine_id, type, from_status, to_status, at, details)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      'machine-linux-1',
      'machine.online',
      'offline',
      'online',
      now - 1000,
      JSON.stringify({ source: 'legacy-test' }),
    ],
  )

  const insertSnapshot = sqlite.prepare(
    `INSERT INTO telemetry_snapshots (
      machine_id, session_id, boot_id, sequence, observed_at, received_at, cpu_pct,
      cpu_user_pct, cpu_system_pct, cpu_iowait_pct, cpu_steal_pct, per_core, load1, load5,
      load15, memory_total_bytes, memory_used_bytes, memory_available_bytes,
      memory_cached_bytes, swap_total_bytes, swap_used_bytes, storage_pct, storage_used_bytes,
      storage_total_bytes, temperature_max_c, uptime_seconds, process_count, gpu
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  for (const sequence of [10, 11]) {
    const observedAt = sequence === 11 ? now : now - 5000
    insertSnapshot.run(
      'machine-linux-1',
      'legacy-session-1',
      'legacy-boot-1',
      sequence,
      observedAt,
      now,
      12.5,
      8,
      4,
      0.5,
      0,
      JSON.stringify([10, 15]),
      0.5,
      0.4,
      0.3,
      16_000_000_000,
      6_000_000_000,
      10_000_000_000,
      2_000_000_000,
      1_000_000_000,
      100_000_000,
      37.5,
      6_000_000_000,
      16_000_000_000,
      45,
      86_400,
      120,
      JSON.stringify([]),
    )
  }
  sqlite.run(
    `INSERT INTO filesystem_samples (
      machine_id, snapshot_sequence, observed_at, mount, fs_type, device, total_bytes,
      used_bytes, available_bytes, read_only
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'machine-linux-1',
      11,
      now,
      '/',
      'ext4',
      '/dev/sda1',
      100_000_000_000,
      40_000_000_000,
      60_000_000_000,
      0,
    ],
  )
  sqlite.run(
    `INSERT INTO disk_io_samples (
      machine_id, snapshot_sequence, observed_at, device, read_bytes, write_bytes, read_ops,
      write_ops, utilization_pct, latency_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ['machine-linux-1', 11, now, '/dev/sda', 1000, 2000, 10, 20, 5.5, 1.2],
  )
  sqlite.run(
    `INSERT INTO network_interface_samples (
      machine_id, snapshot_sequence, observed_at, interface, rx_bytes, tx_bytes, rx_packets,
      tx_packets, rx_errors, tx_errors, rx_dropped, tx_dropped, rx_bps, tx_bps, classification
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ['machine-linux-1', 11, now, 'eth0', 1000, 500, 10, 5, 0, 0, 0, 0, 100, 50, 'ethernet'],
  )
  sqlite.run(
    `INSERT INTO network_interfaces (
      machine_id, name, classification, addresses, speed_mbps, link_up, monitored,
      accounting, last_seen_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ['machine-linux-1', 'eth0', 'ethernet', JSON.stringify(['192.0.2.10/24']), 1000, 1, 1, 1, now],
  )
  sqlite.run(
    `INSERT INTO network_state (
      machine_id, interface, last_rx_bytes, last_tx_bytes, last_rx_packets, last_tx_packets,
      last_observed_at, last_boot_id, last_session_id, resets, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ['machine-linux-1', 'eth0', 1000, 500, 10, 5, now, 'legacy-boot-1', 'legacy-session-1', 0, now],
  )
  sqlite.run(
    `INSERT INTO network_usage_hourly (
      machine_id, interface, bucket_start, rx_bytes, tx_bytes, rx_packets, tx_packets,
      coverage_ms, sample_count, incomplete, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ['machine-linux-1', 'eth0', now - 3_600_000, 1000, 500, 10, 5, 60_000, 1, 0, now],
  )
  sqlite.run(
    `INSERT INTO network_usage_daily (
      machine_id, interface, day_start, rx_bytes, tx_bytes, coverage_ms, incomplete, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ['machine-linux-1', 'eth0', now - 86_400_000, 1000, 500, 60_000, 0, now],
  )
  sqlite.run(
    `INSERT INTO telemetry_rollups (
      machine_id, resolution, bucket_start, sample_count, coverage_ms, cpu_avg, cpu_min,
      cpu_max, cpu_last, memory_avg, memory_min, memory_max, memory_last, storage_avg,
      storage_max, net_rx_avg, net_rx_max, net_tx_avg, net_tx_max, disk_read_avg,
      disk_write_avg, temperature_avg, temperature_max
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'machine-linux-1',
      '1m',
      now - 60_000,
      12,
      60_000,
      12.5,
      5,
      20,
      10,
      37.5,
      30,
      40,
      36,
      37.5,
      40,
      100,
      200,
      50,
      100,
      1000,
      2000,
      45,
      50,
    ],
  )
  sqlite.run(
    `INSERT INTO machine_updates (
      machine_id, pending_count, security_count, reboot_required, detail, checked_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ['machine-linux-1', 2, 1, 0, 'legacy updates', now, now],
  )
  sqlite.run(
    `INSERT INTO services (
      machine_id, name, description, load_state, active_state, sub_state, unit_file_state,
      failed, monitored, ignored, last_changed_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'machine-linux-1',
      'nginx',
      'web server',
      'loaded',
      'active',
      'running',
      'enabled',
      0,
      1,
      0,
      now,
      now,
    ],
  )
  sqlite.run(
    `INSERT INTO containers (
      machine_id, container_id, name, image, state, status, health, restart_count, cpu_pct,
      memory_bytes, memory_limit_bytes, created_at, started_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'machine-linux-1',
      'container-1',
      'web',
      'nginx:1',
      'running',
      'Up 2 hours',
      'healthy',
      0,
      1.5,
      1000,
      2000,
      now - 1000,
      now - 500,
      now,
    ],
  )
  sqlite.run(
    `INSERT INTO latency_rollups (
      source_machine_id, target_machine_id, transport, method, resolution, bucket, avg_rtt_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ['machine-linux-1', 'machine-linux-2', 'lan', 'icmp', '5m', now, 2.5],
  )

  const insertRelease = sqlite.prepare(
    `INSERT INTO agent_releases (
      id, version, arch, checksum, size_bytes, protocol_version, build_timestamp, notes,
      channel, artifact_path, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  insertRelease.run(
    'release-linux-074',
    '0.7.4',
    'amd64',
    '1'.repeat(64),
    1024,
    1,
    now - 100_000,
    'Legacy Linux agent 0.7.4',
    'stable',
    '/var/lib/monitoring/releases/monitoring-agent-0.7.4-linux-amd64',
    now - 100_000,
  )
  insertRelease.run(
    'release-linux-063-arm64',
    '0.6.3',
    'arm64',
    '2'.repeat(64),
    2048,
    1,
    now - 200_000,
    'Legacy Linux arm64 agent 0.6.3',
    'stable',
    '/var/lib/monitoring/releases/monitoring-agent-0.6.3-linux-arm64',
    now - 200_000,
  )
  insertRelease.run(
    'release-linux-080',
    '0.8.0',
    'amd64',
    '3'.repeat(64),
    4096,
    1,
    now - 50_000,
    'Linux agent 0.8.0',
    'stable',
    '/var/lib/monitoring/releases/monitoring-agent-0.8.0-linux-amd64',
    now - 50_000,
  )
  sqlite.run(
    `INSERT INTO rollouts (
      id, name, status, release_id, options, created_by, created_at, started_at, finished_at,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'rollout-1',
      'Legacy rollout',
      'finished',
      'release-linux-074',
      JSON.stringify({ batchSize: 1 }),
      'admin',
      now - 100_000,
      now - 90_000,
      now - 80_000,
      now - 80_000,
    ],
  )
  sqlite.run(
    `INSERT INTO provisioning_jobs (
      id, machine_id, type, status, steps, release_id, requested_by, created_at, started_at,
      finished_at, updated_at, action, params
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'job-1',
      'machine-linux-1',
      'update',
      'succeeded',
      '[]',
      'release-linux-074',
      'admin',
      now - 100_000,
      now - 95_000,
      now - 90_000,
      now - 90_000,
      'agent.update',
      '{}',
    ],
  )
  sqlite.run(
    `INSERT INTO agent_commands (
      id, machine_id, job_id, kind, payload, status, created_at, sent_at, completed_at,
      expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'cmd-1',
      'machine-linux-1',
      'job-1',
      'refresh_collectors',
      '{}',
      'completed',
      now - 100_000,
      now - 99_000,
      now - 98_000,
      now + 60_000,
    ],
  )
  sqlite.run(
    `INSERT INTO backups (
      id, path, size_bytes, checksum, status, trigger, created_at, verified_at, s3_key, s3_error
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'backup-1',
      '/var/backups/monitoring/legacy.sqlite',
      4096,
      'd'.repeat(64),
      'verified',
      'scheduled',
      now - 10_000,
      now - 9_000,
      'backups/legacy.sqlite',
      null,
    ],
  )
  sqlite.run(
    `INSERT INTO software_update_settings (
      id, enabled, offline, active_source, source_name, server_channel, agent_channel,
      cache_retention, version, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ['default', 1, 0, 'local', 'Legacy local', 'stable', 'stable', 2, 3, now],
  )
  sqlite.run(
    'INSERT INTO release_catalog_cache (source_id, etag, last_modified, catalog_json, fetched_at) VALUES (?, ?, ?, ?, ?)',
    ['legacy-source', 'etag-1', 'Mon, 01 Jan 2026 00:00:00 GMT', '{}', now],
  )
  sqlite.run(
    `INSERT INTO release_catalog_entries (
      id, source_id, component, version, channel, release_id, published_at, catalog_json,
      verified_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'entry-1',
      'legacy-source',
      'agent',
      '0.7.4',
      'stable',
      'release-linux-074',
      now - 100_000,
      JSON.stringify({ version: '0.7.4' }),
      now,
      now,
    ],
  )
  sqlite.run(
    `INSERT INTO artifact_downloads (
      id, source_id, component, version, channel, release_id, platform, architecture,
      artifact_name, checksum, size_bytes, status, bytes_downloaded, pinned,
      operator_supplied, created_at, updated_at, completed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'download-1',
      'legacy-source',
      'agent',
      '0.7.4',
      'stable',
      'release-linux-074',
      'linux',
      'amd64',
      'monitoring-agent-0.7.4-linux-amd64',
      '1'.repeat(64),
      1024,
      'ready',
      1024,
      1,
      1,
      now,
      now,
      now,
    ],
  )
  sqlite.run(
    `INSERT INTO provisioning_keys (
      name, public_key, fingerprint, key_type, source, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      'legacy-key',
      'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILegacyKey',
      'SHA256:legacyfingerprint',
      'ssh-ed25519',
      'external',
      now,
      now,
    ],
  )
}

describe('Windows agent database compatibility', () => {
  let directory: string | undefined

  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true })
    directory = undefined
  })

  test('upgrades a populated pre-Phase-9 database preserving data, settings, indexes and foreign keys', async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'monitoring-windows-compat-'))
    const partial = path.join(directory, 'migrations-0013')
    await writePartialMigrations(partial, PRE_PHASE_9_MIGRATION_COUNT)
    const handle = openDatabase(path.join(directory, 'upgrade.sqlite'))
    try {
      runMigrations(handle.db, partial)
      expect(migrationCount(handle.sqlite)).toBe(PRE_PHASE_9_MIGRATION_COUNT)
      seedPrePhase9Database(handle.sqlite)

      const tablesBefore = userTables(handle.sqlite)
      const rowsBefore = snapshotTables(handle.sqlite)
      const indexesBefore = schemaIndexes(handle.sqlite)
      const triggersBefore = schemaTriggers(handle.sqlite)
      const foreignKeysBefore = Object.fromEntries(
        tablesBefore.map((table) => [table, foreignKeyList(handle.sqlite, table)]),
      )
      // Pre-Phase-9 uniqueness rejects duplicate version/arch release rows.
      expect(() =>
        handle.sqlite.run(
          'INSERT INTO agent_releases (id, version, arch, checksum, size_bytes, protocol_version, build_timestamp, artifact_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [
            'release-duplicate-old',
            '0.7.4',
            'amd64',
            'f'.repeat(64),
            10,
            1,
            LEGACY_NOW,
            '/tmp/duplicate',
          ],
        ),
      ).toThrow()

      runMigrations(handle.db)
      expect(migrationCount(handle.sqlite)).toBe(TOTAL_MIGRATION_COUNT)

      // Every pre-existing row remains byte-for-byte accessible through its
      // original columns across all tables, including machine identities,
      // credentials, telemetry history, releases, settings and configuration.
      for (const table of tablesBefore) {
        const originalColumns = rowsBefore[table]?.columns ?? []
        expect(selectTableRows(handle.sqlite, table, originalColumns)).toEqual(
          rowsBefore[table]?.rows,
        )
      }
      expect(rowsBefore.machine_credentials?.rows).toHaveLength(2)
      expect(rowsBefore.telemetry_snapshots?.rows).toHaveLength(2)
      expect(rowsBefore.agent_releases?.rows).toHaveLength(3)
      expect(rowsBefore.app_settings?.rows).toHaveLength(2)
      expect(rowsBefore.agent_configuration_defaults?.rows).toHaveLength(1)
      expect(rowsBefore.agent_configuration_profiles?.rows).toHaveLength(1)
      expect(rowsBefore.agent_configuration_machines?.rows).toHaveLength(1)
      expect(rowsBefore.agent_configuration_revisions?.rows).toHaveLength(1)
      expect(rowsBefore.latency_rollups?.rows).toHaveLength(1)
      expect(
        handle.sqlite
          .query('SELECT transport, method, resolution, avg_rtt_ms FROM latency_rollups')
          .get(),
      ).toEqual({ transport: 'lan', method: 'icmp', resolution: '5m', avg_rtt_ms: 2.5 })

      const storedSettings = handle.sqlite
        .query("SELECT value FROM app_settings WHERE key = 'general'")
        .get() as { value: string }
      expect(JSON.parse(storedSettings.value).publicUrl).toBe('https://legacy.example.com')
      const storedDefaults = handle.sqlite
        .query("SELECT settings, version FROM agent_configuration_defaults WHERE id = 'global'")
        .get() as { settings: string; version: number }
      expect(JSON.parse(storedDefaults.settings)).toEqual({
        enabledCollectors: ['cpu', 'memory', 'filesystem', 'network', 'updates'],
        intervals: { cpu: 10, memory: 15 },
      })
      expect(storedDefaults.version).toBe(3)
      const storedMachineConfig = handle.sqlite
        .query(
          "SELECT mode, profile_id, version, generation, desired_revision, applied_revision, delivery_status, reported_supported_collectors FROM agent_configuration_machines WHERE machine_id = 'machine-linux-1'",
        )
        .get() as {
        mode: string
        profile_id: string
        version: number
        generation: string
        desired_revision: number
        applied_revision: number
        delivery_status: string
        reported_supported_collectors: string
      }
      expect(storedMachineConfig).toEqual({
        mode: 'managed',
        profile_id: 'profile-linux',
        version: 4,
        generation: 'gen-legacy-1',
        desired_revision: 5,
        applied_revision: 5,
        delivery_status: 'synchronized',
        reported_supported_collectors: JSON.stringify([
          'cpu',
          'memory',
          'filesystem',
          'network',
          'updates',
        ]),
      })
      const backup = handle.sqlite
        .query("SELECT s3_key, s3_error FROM backups WHERE id = 'backup-1'")
        .get() as { s3_key: string; s3_error: string | null }
      expect(backup).toEqual({ s3_key: 'backups/legacy.sqlite', s3_error: null })
      const provisioningJob = handle.sqlite
        .query("SELECT machine_id, release_id, status FROM provisioning_jobs WHERE id = 'job-1'")
        .get() as { machine_id: string; release_id: string; status: string }
      expect(provisioningJob).toEqual({
        machine_id: 'machine-linux-1',
        release_id: 'release-linux-074',
        status: 'succeeded',
      })
      const rollout = handle.sqlite
        .query("SELECT release_id FROM rollouts WHERE id = 'rollout-1'")
        .get() as { release_id: string }
      expect(rollout.release_id).toBe('release-linux-074')

      // New columns are nullable/defaulted safely for existing rows.
      const machineRows = handle.sqlite
        .query('SELECT id, platform FROM machines ORDER BY id')
        .all() as Array<{ id: string; platform: string | null }>
      expect(machineRows).toEqual([
        { id: 'machine-linux-1', platform: null },
        { id: 'machine-linux-2', platform: null },
      ])
      const releaseRows = handle.db.select().from(agentReleases).all()
      expect(releaseRows).toHaveLength(3)
      expect(releaseRows.every((row) => row.platform === 'linux')).toBe(true)
      const collectorRows = handle.db
        .select()
        .from(machineCollectors)
        .where(eq(machineCollectors.machineId, 'machine-linux-1'))
        .all()
      expect(collectorRows.map((row) => row.key).sort()).toEqual(['cpu', 'memory', 'updates'])
      expect(collectorRows.every((row) => row.supported === true && row.reason === null)).toBe(true)
      expect(collectorRows.find((row) => row.key === 'memory')?.available).toBe(false)
      expect(collectorRows.find((row) => row.key === 'cpu')?.available).toBe(true)
      // New rows default to supported with nullable reason, and explicit
      // unsupported reasons persist.
      handle.db
        .insert(machineCollectors)
        .values({
          machineId: 'machine-linux-2',
          key: 'cpu',
          available: false,
          updatedAt: LEGACY_NOW,
        })
        .run()
      handle.db
        .insert(machineCollectors)
        .values({
          machineId: 'machine-linux-2',
          key: 'updates',
          available: false,
          supported: false,
          reason: 'unsupported-platform',
          detail: 'Unsupported',
          updatedAt: LEGACY_NOW,
        })
        .run()
      const insertedCollectors = handle.db
        .select()
        .from(machineCollectors)
        .where(eq(machineCollectors.machineId, 'machine-linux-2'))
        .all()
      expect(insertedCollectors.find((row) => row.key === 'cpu')).toMatchObject({
        supported: true,
        reason: null,
      })
      expect(insertedCollectors.find((row) => row.key === 'updates')).toMatchObject({
        supported: false,
        reason: 'unsupported-platform',
      })

      const telemetryColumns = handle.sqlite
        .query("PRAGMA table_info('telemetry_snapshots')")
        .all() as Array<{ name: string; notnull: number; dflt_value: string | null }>
      for (const name of [
        'memory_commit_used_bytes',
        'memory_commit_limit_bytes',
        'memory_commit_peak_bytes',
      ]) {
        const column = telemetryColumns.find((item) => item.name === name)
        expect(column).toMatchObject({ notnull: 0, dflt_value: null })
      }
      const diskColumns = handle.sqlite
        .query("PRAGMA table_info('disk_io_samples')")
        .all() as Array<{ name: string; notnull: number; dflt_value: string | null }>
      for (const name of [
        'read_bps',
        'write_bps',
        'read_iops',
        'write_iops',
        'read_latency_ms',
        'write_latency_ms',
        'queue_length',
      ]) {
        const column = diskColumns.find((item) => item.name === name)
        expect(column).toMatchObject({ notnull: 0, dflt_value: null })
      }
      const legacyDisk = handle.db
        .select()
        .from(diskIoSamples)
        .where(eq(diskIoSamples.machineId, 'machine-linux-1'))
        .get()
      expect(legacyDisk).toMatchObject({
        device: '/dev/sda',
        readBytes: 1000,
        writeBytes: 2000,
        readOps: 10,
        writeOps: 20,
        utilizationPct: 5.5,
        latencyMs: 1.2,
        readBps: null,
        writeBps: null,
        readIops: null,
        writeIops: null,
        readLatencyMs: null,
        writeLatencyMs: null,
        queueLength: null,
      })

      // Existing indexes, triggers and foreign keys are preserved; only the
      // agent_releases uniqueness index is intentionally replaced.
      const indexesAfter = schemaIndexes(handle.sqlite)
      const indexesAfterByName = new Map(indexesAfter.map((index) => [index.name, index]))
      for (const index of indexesBefore) {
        if (index.name === 'agent_releases_version_arch_unique') continue
        expect(indexesAfterByName.get(index.name)).toEqual(index)
      }
      expect(indexesAfterByName.has('agent_releases_version_arch_unique')).toBe(false)
      expect(indexesAfterByName.has('agent_releases_version_platform_arch_unique')).toBe(true)
      expect(schemaTriggers(handle.sqlite)).toEqual(triggersBefore)
      for (const table of tablesBefore) {
        expect(foreignKeyList(handle.sqlite, table)).toEqual(foreignKeysBefore[table])
      }
      expect(handle.sqlite.query('PRAGMA foreign_key_check').all()).toEqual([])
      expect(
        (
          handle.sqlite.query('PRAGMA integrity_check').get() as {
            integrity_check: string
          }
        ).integrity_check,
      ).toBe('ok')
      // Re-running migrations on an upgraded database is a no-op.
      runMigrations(handle.db)
      expect(migrationCount(handle.sqlite)).toBe(TOTAL_MIGRATION_COUNT)
    } finally {
      closeDatabase(handle)
    }
  })

  test('0014 rebuilds release uniqueness for mixed platforms and 0015 enforces durable job constraints', async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'monitoring-windows-compat-'))
    const partial = path.join(directory, 'migrations-0013')
    await writePartialMigrations(partial, PRE_PHASE_9_MIGRATION_COUNT)
    const handle = openDatabase(path.join(directory, 'mixed.sqlite'))
    try {
      runMigrations(handle.db, partial)
      seedPrePhase9Database(handle.sqlite)
      runMigrations(handle.db)
      expect(migrationCount(handle.sqlite)).toBe(TOTAL_MIGRATION_COUNT)

      const indexColumns = (
        handle.sqlite
          .query("PRAGMA index_info('agent_releases_version_platform_arch_unique')")
          .all() as Array<{ seqno: number; name: string }>
      )
        .sort((a, b) => a.seqno - b.seqno)
        .map((row) => row.name)
      expect(indexColumns).toEqual(['version', 'platform', 'arch'])

      handle.sqlite.run(
        `INSERT INTO agent_releases (
          id, version, arch, platform, checksum, size_bytes, protocol_version,
          build_timestamp, artifact_path
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'release-win-074',
          '0.7.4',
          'amd64',
          'windows',
          '4'.repeat(64),
          3072,
          1,
          LEGACY_NOW,
          '/var/lib/monitoring/releases/monitoring-agent-0.7.4-windows-amd64.exe',
        ],
      )
      // Inline platform omitted defaults to linux on fresh inserts.
      handle.sqlite.run(
        `INSERT INTO agent_releases (
          id, version, arch, checksum, size_bytes, protocol_version, build_timestamp,
          artifact_path
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'release-linux-074-arm64',
          '0.7.4',
          'arm64',
          '5'.repeat(64),
          2048,
          1,
          LEGACY_NOW,
          '/var/lib/monitoring/releases/monitoring-agent-0.7.4-linux-arm64',
        ],
      )
      const inserted = handle.sqlite
        .query("SELECT platform FROM agent_releases WHERE id = 'release-linux-074-arm64'")
        .get() as { platform: string }
      expect(inserted.platform).toBe('linux')

      const insertDuplicate = (id: string, platform: string) =>
        handle.sqlite.run(
          `INSERT INTO agent_releases (
            id, version, arch, platform, checksum, size_bytes, protocol_version,
            build_timestamp, artifact_path
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [id, '0.7.4', 'amd64', platform, '6'.repeat(64), 10, 1, LEGACY_NOW, '/tmp/duplicate'],
        )
      expect(() => insertDuplicate('dup-linux', 'linux')).toThrow()
      expect(() => insertDuplicate('dup-windows', 'windows')).toThrow()

      // Release selection is platform-aware on the migrated database while
      // legacy machines with NULL platform still resolve as Linux.
      const logger = createLogger('error')
      const bus = new EventBus(logger)
      const releases = new AgentReleaseService(
        handle.db,
        path.join(directory, 'releases'),
        bus,
        logger,
      )
      expect(releases.latestCompatible('amd64', 1, 'linux')?.version).toBe('0.8.0')
      expect(releases.latestCompatible('amd64', 1, 'windows')?.id).toBe('release-win-074')
      expect(releases.releaseForVersion('0.7.4', 'amd64', 'windows')?.id).toBe('release-win-074')
      expect(releases.releaseForVersion('0.7.4', 'amd64', 'linux')?.id).toBe('release-linux-074')
      const listRows = releases.list()
      expect(listRows.find((row) => row.id === 'release-linux-074')).toMatchObject({
        platform: 'linux',
        installedMachines: 1,
      })
      expect(listRows.find((row) => row.id === 'release-win-074')).toMatchObject({
        platform: 'windows',
        installedMachines: 0,
      })
      expect(
        releases.fleet().find((machine) => machine.machineId === 'machine-linux-1')?.platform,
      ).toBe('linux')

      // Durable update jobs default cleanly, enforce FKs and cascade history.
      handle.db
        .insert(agentUpdateJobs)
        .values({
          id: 'update-job-1',
          machineId: 'machine-linux-1',
          releaseId: 'release-win-074',
          version: '0.7.4',
          checksum: '4'.repeat(64),
          sizeBytes: 3072,
          downloadExpiresAt: LEGACY_NOW + 60_000,
        })
        .run()
      const job = handle.db
        .select()
        .from(agentUpdateJobs)
        .where(eq(agentUpdateJobs.id, 'update-job-1'))
        .get()
      expect(job).toMatchObject({
        operation: 'update',
        platform: 'windows',
        arch: 'amd64',
        state: 'pending',
      })
      expect(job?.createdAt).toBeGreaterThan(0)
      expect(job?.updatedAt).toBeGreaterThan(0)
      handle.db
        .insert(agentUpdateTransitions)
        .values({ jobId: 'update-job-1', state: 'pending', detail: null })
        .run()
      const transition = handle.db
        .select()
        .from(agentUpdateTransitions)
        .where(eq(agentUpdateTransitions.jobId, 'update-job-1'))
        .get()
      expect(transition?.at).toBeGreaterThan(0)
      expect(() =>
        handle.sqlite.run('DELETE FROM agent_releases WHERE id = ?', ['release-win-074']),
      ).toThrow()
      expect(() =>
        handle.sqlite.run(
          `INSERT INTO agent_update_jobs (
            id, machine_id, release_id, version, checksum, size_bytes, download_expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            'update-job-bad',
            'machine-linux-1',
            'missing-release',
            '0.7.4',
            '4'.repeat(64),
            10,
            LEGACY_NOW,
          ],
        ),
      ).toThrow()
      handle.sqlite.run('DELETE FROM machines WHERE id = ?', ['machine-linux-1'])
      expect(
        handle.sqlite.query('SELECT count(*) AS count FROM agent_update_jobs').get() as {
          count: number
        },
      ).toEqual({ count: 0 })
      expect(
        handle.sqlite.query('SELECT count(*) AS count FROM agent_update_transitions').get() as {
          count: number
        },
      ).toEqual({ count: 0 })
      expect(handle.sqlite.query('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      closeDatabase(handle)
    }
  })

  test('fresh installation and migrated populated database produce equivalent schemas', async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'monitoring-windows-compat-'))
    const partial = path.join(directory, 'migrations-0013')
    await writePartialMigrations(partial, PRE_PHASE_9_MIGRATION_COUNT)
    const migrated = openDatabase(path.join(directory, 'migrated.sqlite'))
    const fresh = openDatabase(path.join(directory, 'fresh.sqlite'))
    try {
      runMigrations(migrated.db, partial)
      seedPrePhase9Database(migrated.sqlite)
      runMigrations(migrated.db)
      runMigrations(fresh.db)

      expect(schemaRows(migrated.sqlite)).toEqual(schemaRows(fresh.sqlite))
      expect(migrationLedger(migrated.sqlite)).toEqual(migrationLedger(fresh.sqlite))
      expect(migrated.sqlite.query('PRAGMA foreign_key_check').all()).toEqual([])
      expect(fresh.sqlite.query('PRAGMA foreign_key_check').all()).toEqual([])
      const integrity = fresh.sqlite.query('PRAGMA integrity_check').get() as {
        integrity_check: string
      }
      expect(integrity.integrity_check).toBe('ok')
    } finally {
      closeDatabase(migrated)
      closeDatabase(fresh)
    }
  })

  test('a failed later migration rolls back the entire pending batch atomically', async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'monitoring-windows-compat-'))
    const partial = path.join(directory, 'migrations-0013')
    await writePartialMigrations(partial, PRE_PHASE_9_MIGRATION_COUNT)
    const handle = openDatabase(path.join(directory, 'rollback.sqlite'))
    try {
      runMigrations(handle.db, partial)
      seedPrePhase9Database(handle.sqlite)
      const releaseCountBefore = (
        handle.sqlite.query('SELECT count(*) AS count FROM agent_releases').get() as {
          count: number
        }
      ).count
      // Force migration 0015 to fail after 0014 has already run in this batch.
      handle.sqlite.run('CREATE TABLE agent_update_jobs (legacy_conflict text)')

      expect(() => runMigrations(handle.db)).toThrow()
      expect(migrationCount(handle.sqlite)).toBe(PRE_PHASE_9_MIGRATION_COUNT)
      const machineColumns = (
        handle.sqlite.query("PRAGMA table_info('machines')").all() as Array<{ name: string }>
      ).map((row) => row.name)
      expect(machineColumns).not.toContain('platform')
      const telemetryColumns = (
        handle.sqlite.query("PRAGMA table_info('telemetry_snapshots')").all() as Array<{
          name: string
        }>
      ).map((row) => row.name)
      expect(telemetryColumns).not.toContain('memory_commit_used_bytes')
      const releaseColumns = (
        handle.sqlite.query("PRAGMA table_info('agent_releases')").all() as Array<{ name: string }>
      ).map((row) => row.name)
      expect(releaseColumns).not.toContain('platform')
      expect(
        (
          handle.sqlite.query('SELECT count(*) AS count FROM agent_releases').get() as {
            count: number
          }
        ).count,
      ).toBe(releaseCountBefore)
      // The legacy unique index is restored after rollback.
      const indexes = schemaIndexes(handle.sqlite).map((index) => index.name)
      expect(indexes).toContain('agent_releases_version_arch_unique')
      expect(indexes).not.toContain('agent_releases_version_platform_arch_unique')
      expect(
        (handle.sqlite.query('PRAGMA integrity_check').get() as { integrity_check: string })
          .integrity_check,
      ).toBe('ok')
    } finally {
      closeDatabase(handle)
    }
  })

  test('0016/0017 keep legacy telemetry rows null-safe and persist/map Windows metadata', async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'monitoring-windows-compat-'))
    const partial = path.join(directory, 'migrations-0013')
    await writePartialMigrations(partial, PRE_PHASE_9_MIGRATION_COUNT)
    const handle = openDatabase(path.join(directory, 'telemetry.sqlite'))
    try {
      runMigrations(handle.db, partial)
      seedPrePhase9Database(handle.sqlite)
      runMigrations(handle.db)
      expect(migrationCount(handle.sqlite)).toBe(TOTAL_MIGRATION_COUNT)

      const legacyBundle = latestSnapshotBundle(handle.db, 'machine-linux-1')
      expect(legacyBundle?.snapshot.sequence).toBe(11)
      expect(legacyBundle?.snapshot.memoryCommitUsedBytes).toBeNull()
      expect(legacyBundle?.snapshot.memoryCommitLimitBytes).toBeNull()
      expect(legacyBundle?.snapshot.memoryCommitPeakBytes).toBeNull()
      expect(legacyBundle?.filesystems[0]?.label).toBeNull()
      expect(legacyBundle?.disks[0]?.readBps).toBeNull()
      expect(legacyBundle?.disks[0]?.writeBps).toBeNull()
      expect(legacyBundle?.disks[0]?.readIops).toBeNull()
      expect(legacyBundle?.disks[0]?.writeIops).toBeNull()
      expect(legacyBundle?.disks[0]?.readLatencyMs).toBeNull()
      expect(legacyBundle?.disks[0]?.writeLatencyMs).toBeNull()
      expect(legacyBundle?.disks[0]?.queueLength).toBeNull()
      expect(legacyBundle?.network[0]?.displayName).toBeNull()
      expect(legacyBundle?.network[0]?.description).toBeNull()
      expect(legacyBundle?.network[0]?.mac).toBeNull()
      expect(legacyBundle?.network[0]?.mtu).toBeNull()

      const logger = createLogger('error')
      const bus = new EventBus(logger)
      const machines = new MachineService(handle.db, bus, logger)
      const legacySummary = machines.getSummary('machine-linux-1')
      expect(legacySummary.platform).toBe('linux')
      const legacyDetail = machines.detail('machine-linux-1')
      expect(legacyDetail.interfaces[0]).toMatchObject({
        name: 'eth0',
        displayName: null,
        description: null,
        mac: null,
        mtu: null,
      })

      const telemetry = new TelemetryService(handle.db, machines, bus, logger)
      const observedAt = LEGACY_NOW + 1000
      const base = snapshot()
      const result = telemetry.ingest(
        {
          machineId: 'machine-linux-1',
          bootId: 'legacy-boot-1',
          sessionId: 'windows-session-1',
          receivedAt: observedAt,
          currentSessionId: null,
        },
        12,
        observedAt,
        snapshot({
          memory: {
            ...base.memory,
            commitUsedBytes: 3_000_000_000,
            commitLimitBytes: 10_000_000_000,
            commitPeakBytes: 4_000_000_000,
          },
          filesystems: [
            {
              mount: 'C:',
              fsType: 'NTFS',
              device: '\\\\?\\Volume{1}\\',
              label: 'System',
              totalBytes: 100_000_000_000,
              usedBytes: 40_000_000_000,
              availableBytes: 60_000_000_000,
              readOnly: false,
            },
          ],
          network: [
            {
              interface: 'Ethernet 2',
              name: 'Ethernet 2',
              description: 'Intel Ethernet Adapter',
              mac: '00:11:22:33:44:55',
              mtu: 1500,
              rxBytes: 1000,
              txBytes: 500,
              rxPackets: 10,
              txPackets: 5,
              rxErrors: 0,
              txErrors: 0,
              rxDropped: 0,
              txDropped: 0,
              rxBps: 10,
              txBps: 5,
              linkUp: true,
              speedMbps: 1000,
              addresses: ['192.0.2.20'],
              classification: 'ethernet',
            },
          ],
        }),
      )
      expect(result.accepted).toBe(true)
      const windowsBundle = latestSnapshotBundle(handle.db, 'machine-linux-1')
      expect(windowsBundle?.snapshot.sequence).toBe(12)
      expect(windowsBundle?.snapshot.memoryCommitUsedBytes).toBe(3_000_000_000)
      expect(windowsBundle?.snapshot.memoryCommitLimitBytes).toBe(10_000_000_000)
      expect(windowsBundle?.snapshot.memoryCommitPeakBytes).toBe(4_000_000_000)
      expect(windowsBundle?.filesystems[0]?.label).toBe('System')
      expect(windowsBundle?.network[0]).toMatchObject({
        displayName: 'Ethernet 2',
        description: 'Intel Ethernet Adapter',
        mac: '00:11:22:33:44:55',
        mtu: 1500,
      })
      const windowsDetail = machines.detail('machine-linux-1')
      expect(windowsDetail.interfaces.find((iface) => iface.name === 'Ethernet 2')).toMatchObject({
        displayName: 'Ethernet 2',
        description: 'Intel Ethernet Adapter',
        mac: '00:11:22:33:44:55',
        mtu: 1500,
      })
      // Older rows stay untouched and null-safe after newer Windows metadata arrives.
      expect(windowsDetail.interfaces.find((iface) => iface.name === 'eth0')).toMatchObject({
        displayName: null,
        description: null,
        mac: null,
        mtu: null,
      })
      const oldSnapshot = handle.db
        .select()
        .from(telemetrySnapshots)
        .all()
        .find((row) => row.machineId === 'machine-linux-1' && row.sequence === 11)
      expect(oldSnapshot?.memoryCommitUsedBytes).toBeNull()
    } finally {
      closeDatabase(handle)
    }
  })
})
