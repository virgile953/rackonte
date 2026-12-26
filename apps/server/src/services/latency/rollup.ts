import type { Database } from 'bun:sqlite'

const ROLLUPS = [
  { resolution: '5m', seconds: 300, lookback: 6 * 3_600_000, source: 'raw' },
  { resolution: '1h', seconds: 3600, lookback: 3 * 86_400_000, source: '5m' },
  { resolution: '1d', seconds: 86_400, lookback: 40 * 86_400_000, source: '1h' },
] as const

export function rollupLatency(sqlite: Database, now = Date.now()): void {
  for (const spec of ROLLUPS) {
    const cutoff = now - spec.lookback
    if (spec.source === 'raw') {
      sqlite
        .query(
          `INSERT INTO latency_rollups
            (source_machine_id,target_machine_id,transport,method,resolution,bucket,
             min_rtt_ms,avg_rtt_ms,max_rtt_ms,jitter_ms,packet_loss_pct,
             probe_count,success_count,reachable_count,sample_count,coverage_ms)
           SELECT source_machine_id,target_machine_id,transport,method,?,
             (observed_at / ?) * ?,
             MIN(min_rtt_ms), AVG(avg_rtt_ms), MAX(max_rtt_ms), AVG(jitter_ms),
             SUM(COALESCE(packet_loss_pct, 0) * probe_count) / NULLIF(SUM(probe_count), 0),
             SUM(probe_count), SUM(success_count), SUM(CASE WHEN reachable THEN 1 ELSE 0 END),
             COUNT(*), MAX(observed_at) - MIN(observed_at)
           FROM latency_measurements WHERE observed_at >= ?
           GROUP BY source_machine_id,target_machine_id,transport,method,(observed_at / ?)
           ON CONFLICT(source_machine_id,target_machine_id,transport,method,resolution,bucket) DO UPDATE SET
             min_rtt_ms=excluded.min_rtt_ms,avg_rtt_ms=excluded.avg_rtt_ms,
             max_rtt_ms=excluded.max_rtt_ms,jitter_ms=excluded.jitter_ms,
             packet_loss_pct=excluded.packet_loss_pct,probe_count=excluded.probe_count,
             success_count=excluded.success_count,reachable_count=excluded.reachable_count,
             sample_count=excluded.sample_count,coverage_ms=excluded.coverage_ms`,
        )
        .run(spec.resolution, spec.seconds * 1000, spec.seconds * 1000, cutoff, spec.seconds * 1000)
    } else {
      sqlite
        .query(
          `INSERT INTO latency_rollups
            (source_machine_id,target_machine_id,transport,method,resolution,bucket,
             min_rtt_ms,avg_rtt_ms,max_rtt_ms,jitter_ms,packet_loss_pct,
             probe_count,success_count,reachable_count,sample_count,coverage_ms)
           SELECT source_machine_id,target_machine_id,transport,method,?,
             (bucket / ?) * ?,
             MIN(min_rtt_ms), AVG(avg_rtt_ms), MAX(max_rtt_ms), AVG(jitter_ms),
             SUM(COALESCE(packet_loss_pct, 0) * probe_count) / NULLIF(SUM(probe_count), 0),
             SUM(probe_count), SUM(success_count), SUM(reachable_count), SUM(sample_count),
             MAX(bucket) - MIN(bucket)
           FROM latency_rollups WHERE resolution = ? AND bucket >= ?
           GROUP BY source_machine_id,target_machine_id,transport,method,(bucket / ?)
           ON CONFLICT(source_machine_id,target_machine_id,transport,method,resolution,bucket) DO UPDATE SET
             min_rtt_ms=excluded.min_rtt_ms,avg_rtt_ms=excluded.avg_rtt_ms,
             max_rtt_ms=excluded.max_rtt_ms,jitter_ms=excluded.jitter_ms,
             packet_loss_pct=excluded.packet_loss_pct,probe_count=excluded.probe_count,
             success_count=excluded.success_count,reachable_count=excluded.reachable_count,
             sample_count=excluded.sample_count,coverage_ms=excluded.coverage_ms`,
        )
        .run(
          spec.resolution,
          spec.seconds * 1000,
          spec.seconds * 1000,
          spec.source,
          cutoff,
          spec.seconds * 1000,
        )
    }
  }
}

export interface LatencyRetention {
  latencyRawRetentionHours: number
  latencyFiveMinuteRetentionDays: number
  latencyHourlyRetentionDays: number
  latencyDailyRetentionDays: number
}

export function pruneLatency(
  sqlite: Database,
  retention: LatencyRetention,
  now = Date.now(),
): void {
  sqlite
    .query('DELETE FROM latency_measurements WHERE observed_at < ?')
    .run(now - retention.latencyRawRetentionHours * 3_600_000)
  const cuts = [
    ['5m', retention.latencyFiveMinuteRetentionDays],
    ['1h', retention.latencyHourlyRetentionDays],
    ['1d', retention.latencyDailyRetentionDays],
  ] as const
  for (const [resolution, days] of cuts) {
    sqlite
      .query('DELETE FROM latency_rollups WHERE resolution = ? AND bucket < ?')
      .run(resolution, now - days * 86_400_000)
  }
}
