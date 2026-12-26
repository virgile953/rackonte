import type { AppDatabase } from '@monitoring/database'
import {
  containers,
  diskIoSamples,
  filesystemSamples,
  machineCollectors,
  machineInventory,
  machines,
  machineUpdates,
  networkInterfaceSamples,
  networkInterfaces,
  processSamples,
  processStates,
  services,
  telemetrySnapshots,
} from '@monitoring/database'
import type {
  CollectorState,
  ProcessSample,
  Service,
  TelemetryBatchMessage,
  TelemetrySnapshot,
  Updates,
} from '@monitoring/protocol'
import { and, eq, inArray, sql } from 'drizzle-orm'
import type { EventBus } from '../events.ts'
import type { Logger } from '../logger.ts'
import type { MachineService } from './machines.ts'
import {
  accountingInterfaceNames,
  liveRates,
  recordNetworkUsage,
  usageTargets,
} from './telemetry/network-accounting.ts'
import { decideProcessPersistence, selectProcessHistory } from './telemetry/process-history.ts'

export interface IngestContext {
  machineId: string
  bootId: string
  sessionId: string
  receivedAt: number
  /** The server-verified session. A mismatch is rejected upstream. */
  currentSessionId: string | null
}

export interface IngestResult {
  accepted: boolean
  sequence: number
  duplicate: boolean
  reason?: string
}

interface LatestProcessSnapshot {
  machineId: string
  observedAt: number
  receivedAt: number
  totalProcessCount: number
  processes: ProcessSample[]
}

function sumFiniteRates(values: Array<number | null | undefined>): number | null {
  let total = 0
  let seen = false
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      total += value
      seen = true
    }
  }
  return seen ? total : null
}

export class TelemetryService {
  private readonly latestProcessState = new Map<string, LatestProcessSnapshot>()

  constructor(
    private readonly db: AppDatabase,
    private readonly machines: MachineService,
    private readonly bus: EventBus,
    private readonly logger: Logger,
  ) {
    void this.logger
    this.bus.on('machine.removed', ({ machineId }) => {
      this.latestProcessState.delete(machineId)
    })
  }

  latestProcesses(machineId: string): LatestProcessSnapshot | null {
    return this.latestProcessState.get(machineId) ?? null
  }

  ingest(
    ctx: IngestContext,
    sequence: number,
    observedAt: number,
    snapshot: TelemetrySnapshot,
  ): IngestResult {
    return this.db.transaction((tx) => this.ingestWithin(tx, ctx, sequence, observedAt, snapshot))
  }

  private ingestWithin(
    dbTx: Parameters<Parameters<AppDatabase['transaction']>[0]>[0],
    ctx: IngestContext,
    sequence: number,
    observedAt: number,
    snapshot: TelemetrySnapshot,
  ): IngestResult {
    if (ctx.currentSessionId && ctx.currentSessionId !== ctx.sessionId) {
      return { accepted: false, sequence, duplicate: false, reason: 'session_mismatch' }
    }
    const futureSkew = observedAt - ctx.receivedAt
    if (futureSkew > 5 * 60_000) {
      return { accepted: false, sequence, duplicate: false, reason: 'observed_at_in_future' }
    }
    if (!Number.isFinite(observedAt) || observedAt <= 0) {
      return { accepted: false, sequence, duplicate: false, reason: 'invalid_observed_at' }
    }

    const row = this.machines.getRow(ctx.machineId)
    if (!row) return { accepted: false, sequence, duplicate: false, reason: 'machine_not_found' }

    const storage = this.storageTotals(snapshot)
    const temperatureMax = snapshot.temperatures.length
      ? Math.max(...snapshot.temperatures.map((sensor) => sensor.celsius))
      : null
    const accounting = accountingInterfaceNames(this.db, ctx.machineId)
    const netRates = liveRates(accounting, snapshot.network)

    let inserted = false
    const targets = usageTargets(accounting, snapshot.network)
    dbTx.transaction((tx) => {
      const snapshotRow = tx
        .insert(telemetrySnapshots)
        .values({
          machineId: ctx.machineId,
          sessionId: ctx.sessionId,
          bootId: ctx.bootId,
          sequence,
          observedAt,
          receivedAt: ctx.receivedAt,
          cpuPct: snapshot.cpu.usagePct,
          cpuUserPct: snapshot.cpu.userPct,
          cpuSystemPct: snapshot.cpu.systemPct,
          cpuIowaitPct: snapshot.cpu.iowaitPct,
          cpuStealPct: snapshot.cpu.stealPct,
          perCore: snapshot.cpu.perCorePct,
          load1: snapshot.cpu.load1,
          load5: snapshot.cpu.load5,
          load15: snapshot.cpu.load15,
          memoryTotalBytes: snapshot.memory.totalBytes,
          memoryUsedBytes: snapshot.memory.usedBytes,
          memoryAvailableBytes: snapshot.memory.availableBytes,
          memoryCachedBytes: snapshot.memory.cachedBytes,
          swapTotalBytes: snapshot.memory.swapTotalBytes,
          swapUsedBytes: snapshot.memory.swapUsedBytes,
          memoryCommitUsedBytes: snapshot.memory.commitUsedBytes ?? null,
          memoryCommitLimitBytes: snapshot.memory.commitLimitBytes ?? null,
          memoryCommitPeakBytes: snapshot.memory.commitPeakBytes ?? null,
          netRxBps: netRates.rx,
          netTxBps: netRates.tx,
          diskReadBps: sumFiniteRates(snapshot.disks.map((disk) => disk.readBps)),
          diskWriteBps: sumFiniteRates(snapshot.disks.map((disk) => disk.writeBps)),
          storagePct: storage.pct,
          storageUsedBytes: storage.used,
          storageTotalBytes: storage.total,
          temperatureMaxC: temperatureMax,
          uptimeSeconds: snapshot.uptimeSeconds,
          processCount: snapshot.processCount,
          gpu: snapshot.gpus,
        })
        .onConflictDoNothing()
        .returning({ id: telemetrySnapshots.id })
        .get()
      if (!snapshotRow) return
      inserted = true

      for (const filesystem of snapshot.filesystems) {
        tx.insert(filesystemSamples)
          .values({
            machineId: ctx.machineId,
            snapshotSequence: sequence,
            observedAt,
            mount: filesystem.mount,
            fsType: filesystem.fsType,
            device: filesystem.device,
            label: filesystem.label ?? null,
            totalBytes: filesystem.totalBytes,
            usedBytes: filesystem.usedBytes,
            availableBytes: filesystem.availableBytes,
            readOnly: filesystem.readOnly,
          })
          .run()
      }
      for (const disk of snapshot.disks) {
        tx.insert(diskIoSamples)
          .values({
            machineId: ctx.machineId,
            snapshotSequence: sequence,
            observedAt,
            device: disk.device,
            readBytes: disk.readBytes,
            writeBytes: disk.writeBytes,
            readOps: disk.readOps,
            writeOps: disk.writeOps,
            readBps: disk.readBps ?? null,
            writeBps: disk.writeBps ?? null,
            readIops: disk.readIops ?? null,
            writeIops: disk.writeIops ?? null,
            readLatencyMs: disk.readLatencyMs ?? null,
            writeLatencyMs: disk.writeLatencyMs ?? null,
            queueLength: disk.queueLength ?? null,
            utilizationPct: disk.utilizationPct ?? null,
            latencyMs: disk.latencyMs ?? null,
          })
          .run()
      }
      for (const iface of snapshot.network) {
        // Persist per-interface time series only for interfaces that matter for
        // accounting or bandwidth charts. Container, loopback and virtual
        // interfaces are still kept in the inventory below, but writing a raw
        // sample for every ephemeral interface on every snapshot dominates the
        // database without adding useful history.
        const relevantInterface =
          targets.includes(iface.interface) ||
          ['ethernet', 'public-vps', 'wireless', 'tailscale'].includes(iface.classification)
        if (relevantInterface) {
          tx.insert(networkInterfaceSamples)
            .values({
              machineId: ctx.machineId,
              snapshotSequence: sequence,
              observedAt,
              interface: iface.interface,
              rxBytes: iface.rxBytes,
              txBytes: iface.txBytes,
              rxPackets: iface.rxPackets,
              txPackets: iface.txPackets,
              rxErrors: iface.rxErrors,
              txErrors: iface.txErrors,
              rxDropped: iface.rxDropped,
              txDropped: iface.txDropped,
              rxBps: iface.rxBps ?? null,
              txBps: iface.txBps ?? null,
              classification: iface.classification,
              displayName: iface.name ?? null,
              description: iface.description ?? null,
              mac: iface.mac ?? null,
              mtu: iface.mtu ?? null,
            })
            .run()
        }

        tx.insert(networkInterfaces)
          .values({
            machineId: ctx.machineId,
            name: iface.interface,
            classification: iface.classification,
            addresses: iface.addresses,
            displayName: iface.name ?? null,
            description: iface.description ?? null,
            mac: iface.mac ?? null,
            mtu: iface.mtu ?? null,
            speedMbps: iface.speedMbps ?? null,
            linkUp: iface.linkUp ?? null,
            lastSeenAt: ctx.receivedAt,
          })
          .onConflictDoUpdate({
            target: [networkInterfaces.machineId, networkInterfaces.name],
            set: {
              classification: iface.classification,
              addresses: iface.addresses,
              displayName: iface.name ?? null,
              description: iface.description ?? null,
              mac: iface.mac ?? null,
              mtu: iface.mtu ?? null,
              speedMbps: iface.speedMbps ?? null,
              linkUp: iface.linkUp ?? null,
              lastSeenAt: ctx.receivedAt,
            },
          })
          .run()

        if (targets.includes(iface.interface)) {
          recordNetworkUsage(
            tx,
            {
              machineId: ctx.machineId,
              bootId: ctx.bootId,
              sessionId: ctx.sessionId,
              observedAt,
            },
            iface,
          )
        }
      }
    })

    if (!inserted) return { accepted: true, sequence, duplicate: true }

    const latest = row.lastObservationAt
    const addressSet = new Set<string>()
    for (const iface of snapshot.network) {
      if (!['ethernet', 'public-vps', 'wireless', 'tailscale'].includes(iface.classification))
        continue
      for (const address of iface.addresses) {
        const value = address.split('/')[0]?.replace(/%.*$/, '') ?? ''
        if (!value || value === '127.0.0.1' || value === '::1' || value.startsWith('fe80:'))
          continue
        addressSet.add(value)
      }
    }
    const ipAddresses = [...addressSet].slice(0, 32)
    const addressesChanged =
      ipAddresses.length > 0 && JSON.stringify(ipAddresses) !== JSON.stringify(row.ipAddresses)
    if (latest === null || observedAt >= latest) {
      this.db
        .update(machines)
        .set({
          ...(addressesChanged ? { ipAddresses } : {}),
          cpuPct: snapshot.cpu.usagePct,
          cpuCores: snapshot.cpu.logicalCores,
          memoryPct:
            snapshot.memory.totalBytes > 0
              ? (snapshot.memory.usedBytes / snapshot.memory.totalBytes) * 100
              : 0,
          memoryUsedBytes: snapshot.memory.usedBytes,
          memoryTotalBytes: snapshot.memory.totalBytes,
          storagePct: storage.pct,
          storageUsedBytes: storage.used,
          storageTotalBytes: storage.total,
          netRxBps: netRates.rx,
          netTxBps: netRates.tx,
          uptimeSeconds: snapshot.uptimeSeconds,
          lastObservationAt: observedAt,
          updatedAt: ctx.receivedAt,
        })
        .where(
          and(
            eq(machines.id, ctx.machineId),
            sql`(${machines.lastObservationAt} IS NULL OR ${machines.lastObservationAt} <= ${observedAt})`,
          ),
        )
        .run()
    }

    this.machines.markOnlineFromPresence(ctx.machineId, ctx.receivedAt)
    this.bus.emit('telemetry.received', {
      machineId: ctx.machineId,
      receivedAt: ctx.receivedAt,
      observedAt,
      netRxBps: netRates.rx,
      netTxBps: netRates.tx,
      snapshot,
    })
    return { accepted: true, sequence, duplicate: false }
  }

  ingestBatch(ctx: IngestContext, batch: TelemetryBatchMessage): IngestResult[] {
    const ordered = [...batch.items].sort((a, b) => a.observedAt - b.observedAt)
    return this.db.transaction((tx) => {
      const results: IngestResult[] = []
      for (const item of ordered) {
        results.push(this.ingestWithin(tx, ctx, item.seq, item.observedAt, item.snapshot))
      }
      return results
    })
  }

  recordInventory(
    machineId: string,
    observedAt: number,
    inventory: { hardware: Record<string, unknown>; system: Record<string, unknown> },
    tailscale: Record<string, unknown> | null,
  ): void {
    this.db
      .insert(machineInventory)
      .values({
        machineId,
        collectedAt: observedAt,
        hardware: inventory.hardware,
        system: inventory.system,
        tailscale: tailscale ?? null,
      })
      .run()
    const system = inventory.system as { hostname?: string }
    const tailscaleInfo = tailscale as { dnsName?: string | null } | null
    const updates: { hostname?: string; tailscaleDnsName?: string; updatedAt: number } = {
      updatedAt: Date.now(),
    }
    if (system?.hostname) updates.hostname = system.hostname
    if (tailscaleInfo?.dnsName) updates.tailscaleDnsName = tailscaleInfo.dnsName
    if (updates.hostname || updates.tailscaleDnsName) {
      this.db.update(machines).set(updates).where(eq(machines.id, machineId)).run()
    }
    this.bus.emit('machine.changed', { machineId })
  }

  recordCollectors(machineId: string, collectors: CollectorState[]): void {
    const now = Date.now()
    const critical = new Set(['cpu', 'memory', 'network', 'filesystem'])
    let criticalFailure = false
    this.db.transaction((tx) => {
      for (const collector of collectors) {
        const supported = collector.supported ?? true
        if (critical.has(collector.key) && supported && !collector.available) criticalFailure = true
        tx.insert(machineCollectors)
          .values({
            machineId,
            key: collector.key,
            available: collector.available,
            supported,
            reason: collector.reason ?? null,
            detail: collector.detail ?? null,
            lastSuccessAt: collector.lastSuccessAt ?? null,
            lastErrorAt: collector.lastErrorAt ?? null,
            lastError: collector.lastError ?? null,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: [machineCollectors.machineId, machineCollectors.key],
            set: {
              available: collector.available,
              supported,
              reason: collector.reason ?? null,
              detail: collector.detail ?? null,
              lastSuccessAt: collector.lastSuccessAt ?? null,
              lastErrorAt: collector.lastErrorAt ?? null,
              lastError: collector.lastError ?? null,
              updatedAt: now,
            },
          })
          .run()
      }
    })
    const row = this.machines.getRow(machineId)
    if (!row || row.status === 'maintenance' || row.status === 'disabled') return
    if (criticalFailure && row.status === 'online') {
      this.machines.transition(machineId, 'degraded', 'collector-failure')
    } else if (!criticalFailure && row.status === 'degraded') {
      this.machines.transition(machineId, 'online', 'collectors-recovered')
    }
  }

  recordServices(machineId: string, incoming: Service[]): void {
    const now = Date.now()
    this.db.transaction((tx) => {
      const existing = tx
        .select({ name: services.name, ignored: services.ignored })
        .from(services)
        .where(eq(services.machineId, machineId))
        .all()
      const ignored = new Set(existing.filter((service) => service.ignored).map((s) => s.name))
      for (const service of incoming) {
        if (ignored.has(service.name)) continue
        tx.insert(services)
          .values({
            machineId,
            name: service.name,
            description: service.description ?? null,
            loadState: service.loadState,
            activeState: service.activeState,
            subState: service.subState,
            unitFileState: service.unitFileState ?? null,
            failed: service.failed,
            lastChangedAt: service.lastChangedAt ?? null,
            monitored: true,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: [services.machineId, services.name],
            set: {
              description: service.description ?? null,
              loadState: service.loadState,
              activeState: service.activeState,
              subState: service.subState,
              unitFileState: service.unitFileState ?? null,
              failed: service.failed,
              lastChangedAt: service.lastChangedAt ?? null,
              updatedAt: now,
            },
          })
          .run()
      }
      const names = new Set(incoming.map((service) => service.name))
      const stale = existing.filter(
        (service) => !ignored.has(service.name) && !names.has(service.name),
      )
      if (stale.length) {
        tx.delete(services)
          .where(
            and(
              eq(services.machineId, machineId),
              inArray(
                services.name,
                stale.map((service) => service.name),
              ),
            ),
          )
          .run()
      }
    })
    this.bus.emit('service.changed', { machineId })
  }

  recordProcesses(
    machineId: string,
    observedAt: number,
    receivedAt: number,
    totalProcessCount: number,
    incoming: ProcessSample[],
  ): { accepted: boolean; reason?: string } {
    if (!Number.isFinite(observedAt) || observedAt <= 0) {
      return { accepted: false, reason: 'invalid_observed_at' }
    }
    if (observedAt - receivedAt > 5 * 60_000) {
      return { accepted: false, reason: 'observed_at_in_future' }
    }
    const row = this.machines.getRow(machineId)
    if (!row) return { accepted: false, reason: 'machine_not_found' }
    const existing = this.db
      .select()
      .from(processStates)
      .where(eq(processStates.machineId, machineId))
      .get()
    const cached = this.latestProcessState.get(machineId)
    const decision = decideProcessPersistence(existing, cached?.observedAt ?? null, observedAt)
    if (decision.stale) return { accepted: true, reason: 'stale_report' }
    const processes = incoming.slice(0, 160)
    const history = decision.persistHistory ? selectProcessHistory(processes) : []
    this.db.transaction((tx) => {
      if (decision.persistState) {
        tx.insert(processStates)
          .values({
            machineId,
            observedAt,
            receivedAt,
            totalProcessCount,
            processes,
            lastHistoryAt: decision.lastHistoryAt,
            updatedAt: receivedAt,
          })
          .onConflictDoUpdate({
            target: processStates.machineId,
            set: {
              observedAt,
              receivedAt,
              totalProcessCount,
              processes,
              lastHistoryAt: decision.lastHistoryAt,
              updatedAt: receivedAt,
            },
          })
          .run()
      }
      if (history.length) {
        tx.insert(processSamples)
          .values(
            history.map((process) => ({
              machineId,
              observedAt,
              pid: process.pid,
              startedAt: process.startedAt,
              name: process.name,
              command: process.command,
              state: process.state,
              threads: process.threads,
              cpuPct: process.cpuPct,
              cpuLazyPct: process.cpuLazyPct,
              memoryBytes: process.memoryBytes,
              memoryPct: process.memoryPct,
            })),
          )
          .onConflictDoNothing()
          .run()
      }
    })
    this.latestProcessState.set(machineId, {
      machineId,
      observedAt,
      receivedAt,
      totalProcessCount,
      processes,
    })
    this.bus.emit('processes.received', {
      machineId,
      observedAt,
      receivedAt,
      totalProcessCount,
      processes,
    })
    return { accepted: true }
  }

  recordContainers(machineId: string, incoming: unknown[]): void {
    const now = Date.now()
    this.db.transaction((tx) => {
      const seen = new Set<string>()
      for (const raw of incoming) {
        const container = raw as {
          id: string
          name: string
          image: string
          state: string
          status: string
          health?: string | null
          restartCount?: number
          cpuPct?: number | null
          memoryBytes?: number | null
          memoryLimitBytes?: number | null
          networkRxBytes?: number | null
          networkTxBytes?: number | null
          blockReadBytes?: number | null
          blockWriteBytes?: number | null
          createdAt?: number | null
          startedAt?: number | null
        }
        seen.add(container.id)
        tx.insert(containers)
          .values({
            machineId,
            containerId: container.id,
            name: container.name,
            image: container.image,
            state: container.state,
            status: container.status,
            health: container.health ?? null,
            restartCount: container.restartCount ?? 0,
            cpuPct: container.cpuPct ?? null,
            memoryBytes: container.memoryBytes ?? null,
            memoryLimitBytes: container.memoryLimitBytes ?? null,
            networkRxBytes: container.networkRxBytes ?? null,
            networkTxBytes: container.networkTxBytes ?? null,
            blockReadBytes: container.blockReadBytes ?? null,
            blockWriteBytes: container.blockWriteBytes ?? null,
            createdAt: container.createdAt ?? null,
            startedAt: container.startedAt ?? null,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: [containers.machineId, containers.containerId],
            set: {
              name: container.name,
              image: container.image,
              state: container.state,
              status: container.status,
              health: container.health ?? null,
              restartCount: container.restartCount ?? 0,
              cpuPct: container.cpuPct ?? null,
              memoryBytes: container.memoryBytes ?? null,
              memoryLimitBytes: container.memoryLimitBytes ?? null,
              networkRxBytes: container.networkRxBytes ?? null,
              networkTxBytes: container.networkTxBytes ?? null,
              blockReadBytes: container.blockReadBytes ?? null,
              blockWriteBytes: container.blockWriteBytes ?? null,
              startedAt: container.startedAt ?? null,
              updatedAt: now,
            },
          })
          .run()
      }
      const stale = tx
        .select({ id: containers.containerId })
        .from(containers)
        .where(eq(containers.machineId, machineId))
        .all()
        .filter((row) => !seen.has(row.id))
      if (stale.length) {
        tx.delete(containers)
          .where(
            and(
              eq(containers.machineId, machineId),
              inArray(
                containers.containerId,
                stale.map((row) => row.id),
              ),
            ),
          )
          .run()
      }
    })
    this.bus.emit('service.changed', { machineId })
  }

  recordUpdates(machineId: string, updates: Updates): void {
    this.db
      .insert(machineUpdates)
      .values({
        machineId,
        pendingCount: updates.pendingCount,
        securityCount: updates.securityCount,
        rebootRequired: updates.rebootRequired,
        detail: updates.detail ?? null,
        checkedAt: updates.checkedAt,
        updatedAt: Date.now(),
      })
      .onConflictDoUpdate({
        target: machineUpdates.machineId,
        set: {
          pendingCount: updates.pendingCount,
          securityCount: updates.securityCount,
          rebootRequired: updates.rebootRequired,
          detail: updates.detail ?? null,
          checkedAt: updates.checkedAt,
          updatedAt: Date.now(),
        },
      })
      .run()
    this.bus.emit('machine.changed', { machineId })
  }

  private storageTotals(snapshot: TelemetrySnapshot): {
    pct: number | null
    used: number | null
    total: number | null
  } {
    if (!snapshot.filesystems.length) return { pct: null, used: null, total: null }
    let total = 0
    let used = 0
    for (const filesystem of snapshot.filesystems) {
      if (filesystem.totalBytes <= 0) continue
      total += filesystem.totalBytes
      used += filesystem.usedBytes
    }
    if (total <= 0) return { pct: null, used: null, total: null }
    return { pct: (used / total) * 100, used, total }
  }
}
