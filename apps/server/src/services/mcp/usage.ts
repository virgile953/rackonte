import type { AppDatabase } from '@monitoring/database'
import { telemetrySnapshots } from '@monitoring/database'
import { and, eq, gte, lte, sql } from 'drizzle-orm'
import { latestSnapshotBundle } from '../telemetry/history-reads.ts'

export const MCP_USAGE_WINDOWS = [
  { key: 'last_5m', label: 'last 5 minutes', durationMs: 5 * 60_000 },
  { key: 'last_30m', label: 'last 30 minutes', durationMs: 30 * 60_000 },
  { key: 'last_1h', label: 'last hour', durationMs: 60 * 60_000 },
  { key: 'last_6h', label: 'last 6 hours', durationMs: 6 * 60 * 60_000 },
] as const

export type UsageWindowKey = (typeof MCP_USAGE_WINDOWS)[number]['key']

function finite(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function round(value: number | null, digits = 2): number | null {
  if (value === null) return null
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

export function machineUsageSummary(db: AppDatabase, machineId: string, now = Date.now()) {
  const windows = Object.fromEntries(
    MCP_USAGE_WINDOWS.map((window) => {
      const from = now - window.durationMs
      const row = db
        .select({
          sampleCount: sql<number>`count(*)`,
          cpuAvg: sql<number | null>`avg(${telemetrySnapshots.cpuPct})`,
          cpuMin: sql<number | null>`min(${telemetrySnapshots.cpuPct})`,
          cpuMax: sql<number | null>`max(${telemetrySnapshots.cpuPct})`,
          memoryUsedAvg: sql<number | null>`avg(${telemetrySnapshots.memoryUsedBytes})`,
          memoryTotalAvg: sql<number | null>`avg(${telemetrySnapshots.memoryTotalBytes})`,
          memoryPctAvg: sql<
            number | null
          >`avg(case when ${telemetrySnapshots.memoryTotalBytes} > 0 then ${telemetrySnapshots.memoryUsedBytes} * 100.0 / ${telemetrySnapshots.memoryTotalBytes} else null end)`,
          storagePctAvg: sql<number | null>`avg(${telemetrySnapshots.storagePct})`,
          netRxBpsAvg: sql<number | null>`avg(${telemetrySnapshots.netRxBps})`,
          netTxBpsAvg: sql<number | null>`avg(${telemetrySnapshots.netTxBps})`,
          diskReadBpsAvg: sql<number | null>`avg(${telemetrySnapshots.diskReadBps})`,
          diskWriteBpsAvg: sql<number | null>`avg(${telemetrySnapshots.diskWriteBps})`,
          temperatureAvg: sql<number | null>`avg(${telemetrySnapshots.temperatureMaxC})`,
          temperatureMax: sql<number | null>`max(${telemetrySnapshots.temperatureMaxC})`,
        })
        .from(telemetrySnapshots)
        .where(
          and(
            eq(telemetrySnapshots.machineId, machineId),
            gte(telemetrySnapshots.observedAt, from),
            lte(telemetrySnapshots.observedAt, now),
          ),
        )
        .get()
      const sampleCount = Number(row?.sampleCount ?? 0)
      return [
        window.key,
        {
          label: window.label,
          from,
          to: now,
          durationMs: window.durationMs,
          sampleCount,
          cpuPct: {
            avg: round(finite(row?.cpuAvg)),
            min: round(finite(row?.cpuMin)),
            max: round(finite(row?.cpuMax)),
          },
          memory: {
            usedBytesAvg: round(finite(row?.memoryUsedAvg), 0),
            totalBytesAvg: round(finite(row?.memoryTotalAvg), 0),
            pctAvg: round(finite(row?.memoryPctAvg)),
          },
          storagePctAvg: round(finite(row?.storagePctAvg)),
          network: {
            rxBpsAvg: round(finite(row?.netRxBpsAvg)),
            txBpsAvg: round(finite(row?.netTxBpsAvg)),
          },
          disk: {
            readBpsAvg: round(finite(row?.diskReadBpsAvg)),
            writeBpsAvg: round(finite(row?.diskWriteBpsAvg)),
          },
          temperatureMaxC: {
            avg: round(finite(row?.temperatureAvg)),
            max: round(finite(row?.temperatureMax)),
          },
        },
      ]
    }),
  ) as Record<UsageWindowKey, ReturnType<typeof formatWindowShape>>

  const bundle = latestSnapshotBundle(db, machineId)
  if (!bundle) {
    return { machineId, windows, current: null }
  }
  const { snapshot } = bundle
  const memoryPct =
    snapshot.memoryTotalBytes > 0
      ? (snapshot.memoryUsedBytes / snapshot.memoryTotalBytes) * 100
      : null
  return {
    machineId,
    current: {
      observedAt: snapshot.observedAt,
      receivedAt: snapshot.receivedAt,
      uptimeSeconds: snapshot.uptimeSeconds,
      processCount: snapshot.processCount,
      cpu: {
        pct: round(snapshot.cpuPct),
        userPct: round(snapshot.cpuUserPct),
        systemPct: round(snapshot.cpuSystemPct),
        iowaitPct: round(snapshot.cpuIowaitPct),
        stealPct: round(snapshot.cpuStealPct),
        perCorePct: snapshot.perCore,
        load1: snapshot.load1,
        load5: snapshot.load5,
        load15: snapshot.load15,
        temperatureMaxC: snapshot.temperatureMaxC,
      },
      memory: {
        totalBytes: snapshot.memoryTotalBytes,
        usedBytes: snapshot.memoryUsedBytes,
        availableBytes: snapshot.memoryAvailableBytes,
        cachedBytes: snapshot.memoryCachedBytes,
        pct: round(memoryPct),
        swapTotalBytes: snapshot.swapTotalBytes,
        swapUsedBytes: snapshot.swapUsedBytes,
        commitUsedBytes: snapshot.memoryCommitUsedBytes,
        commitLimitBytes: snapshot.memoryCommitLimitBytes,
        commitPeakBytes: snapshot.memoryCommitPeakBytes,
      },
      storage: {
        usedBytes: snapshot.storageUsedBytes,
        totalBytes: snapshot.storageTotalBytes,
        pct: snapshot.storagePct,
      },
      network: {
        rxBps: snapshot.netRxBps,
        txBps: snapshot.netTxBps,
        interfaces: bundle.network.map((iface) => ({
          interface: iface.interface,
          displayName: iface.displayName,
          classification: iface.classification,
          rxBytes: iface.rxBytes,
          txBytes: iface.txBytes,
          rxBps: iface.rxBps,
          txBps: iface.txBps,
          mac: iface.mac,
          mtu: iface.mtu,
        })),
      },
      disks: {
        readBps: snapshot.diskReadBps,
        writeBps: snapshot.diskWriteBps,
        devices: bundle.disks.map((disk) => ({
          device: disk.device,
          readBytes: disk.readBytes,
          writeBytes: disk.writeBytes,
          readOps: disk.readOps,
          writeOps: disk.writeOps,
          readBps: disk.readBps,
          writeBps: disk.writeBps,
          readIops: disk.readIops,
          writeIops: disk.writeIops,
          readLatencyMs: disk.readLatencyMs,
          writeLatencyMs: disk.writeLatencyMs,
          utilizationPct: disk.utilizationPct,
          latencyMs: disk.latencyMs,
          queueLength: disk.queueLength,
        })),
      },
      filesystems: bundle.filesystems.map((filesystem) => ({
        mount: filesystem.mount,
        fsType: filesystem.fsType,
        device: filesystem.device,
        label: filesystem.label,
        totalBytes: filesystem.totalBytes,
        usedBytes: filesystem.usedBytes,
        availableBytes: filesystem.availableBytes,
        readOnly: filesystem.readOnly,
      })),
      gpus: Array.isArray(snapshot.gpu) ? snapshot.gpu : [],
    },
    windows,
  }
}

function formatWindowShape() {
  return {
    label: '',
    from: 0,
    to: 0,
    durationMs: 0,
    sampleCount: 0,
    cpuPct: { avg: null as number | null, min: null as number | null, max: null as number | null },
    memory: {
      usedBytesAvg: null as number | null,
      totalBytesAvg: null as number | null,
      pctAvg: null as number | null,
    },
    storagePctAvg: null as number | null,
    network: { rxBpsAvg: null as number | null, txBpsAvg: null as number | null },
    disk: { readBpsAvg: null as number | null, writeBpsAvg: null as number | null },
    temperatureMaxC: { avg: null as number | null, max: null as number | null },
  }
}
