import type { AppDatabase } from '@monitoring/database'
import {
  availabilityEvents,
  containers,
  enrollmentTokens,
  incidents,
  latencyRollups,
  machineInventory,
  machines,
  machineUpdates,
  networkInterfaces,
  provisioningJobs,
  services,
} from '@monitoring/database'
import type {
  AvailabilityEventDTO,
  ContainerDTO,
  Inventory,
  MachineDetail,
  MachineSummary,
  NetworkInterfaceDTO,
  ServiceDTO,
  TailscaleInfo,
  UpdatesDTO,
} from '@monitoring/protocol'
import { PLATFORM_WINDOWS_CAPABILITY } from '@monitoring/shared'
import { and, count, desc, eq, inArray, or } from 'drizzle-orm'
import type { EventBus } from '../events.ts'
import type { Logger } from '../logger.ts'
import { getSettings } from '../settings.ts'
import {
  effectiveAvailabilityWindows,
  effectiveHeartbeatMsForMachine,
} from './agent-configuration/common.ts'
import {
  looksLikeWindowsOs,
  normalizeMachineArchitecture,
  normalizePlatform,
  resolvePlatform,
} from './platform.ts'

export type MachineRow = typeof machines.$inferSelect

const ACTIVE_STATUSES = ['open', 'acknowledged'] as const

export class MachineService {
  constructor(
    private readonly db: AppDatabase,
    private readonly bus: EventBus,
    private readonly logger: Logger,
  ) {}

  getRow(id: string): MachineRow | null {
    return this.db.select().from(machines).where(eq(machines.id, id)).get() ?? null
  }

  requireRow(id: string): MachineRow {
    const row = this.getRow(id)
    if (!row) throw new MachineNotFoundError(id)
    return row
  }

  listRows(): MachineRow[] {
    return this.db.select().from(machines).orderBy(machines.displayName).all()
  }

  incidentCounts(): Map<string, number> {
    const rows = this.db
      .select({ machineId: incidents.machineId, value: count() })
      .from(incidents)
      .where(inArray(incidents.status, [...ACTIVE_STATUSES]))
      .groupBy(incidents.machineId)
      .all()
    const map = new Map<string, number>()
    for (const row of rows) {
      if (row.machineId) map.set(row.machineId, row.value)
    }
    return map
  }

  summary(row: MachineRow, activeIncidents = 0): MachineSummary {
    const settings = getSettings(this.db)
    const windows = effectiveAvailabilityWindows(
      row.unreachableAfterSeconds || settings.monitoring.unreachableAfterSeconds,
      row.offlineAfterSeconds || settings.monitoring.offlineAfterSeconds,
      effectiveHeartbeatMsForMachine(this.db, row.id),
    )
    const lastHeartbeat = row.lastHeartbeatAt ?? row.lastSeenAt
    const collecting =
      (row.status === 'online' || row.status === 'degraded') &&
      lastHeartbeat !== null &&
      Date.now() - lastHeartbeat < windows.offlineMs
    return {
      id: row.id,
      displayName: row.displayName,
      hostname: row.hostname,
      status: row.status as MachineSummary['status'],
      category: row.category as MachineSummary['category'],
      availabilityPolicy: row.availabilityPolicy as MachineSummary['availabilityPolicy'],
      provider: row.provider,
      tags: row.tags ?? [],
      incidentsMuted: row.incidentsMuted,
      architecture: row.architecture,
      os: row.os,
      osVersion: row.osVersion,
      platform: resolvePlatform({
        platform: row.platform,
        os: row.os,
        capabilities: row.capabilities,
      }),
      kernel: row.kernel,
      agentVersion: row.agentVersion,
      protocolVersion: row.protocolVersion,
      capabilities: row.capabilities ?? [],
      bootId: row.bootId,
      sessionId: row.sessionId,
      lastSeenAt: row.lastSeenAt,
      lastHeartbeatAt: row.lastHeartbeatAt,
      lastObservationAt: row.lastObservationAt,
      firstSeenAt: row.firstSeenAt,
      uptimeSeconds: row.uptimeSeconds,
      cpuPct: row.cpuPct,
      memoryPct: row.memoryPct,
      memoryUsedBytes: row.memoryUsedBytes,
      memoryTotalBytes: row.memoryTotalBytes,
      storagePct: row.storagePct,
      storageUsedBytes: row.storageUsedBytes,
      storageTotalBytes: row.storageTotalBytes,
      netRxBps: row.netRxBps,
      netTxBps: row.netTxBps,
      ipAddresses: row.ipAddresses ?? [],
      tailscaleDnsName: row.tailscaleDnsName,
      activeIncidents,
      collecting,
      maintenanceUntil: row.maintenanceUntil,
      disabled: row.status === 'disabled',
      expectedOffline: this.isExpectedOffline(row, settings.monitoring.incidentGraceSeconds),
      managementEnabled: row.managementEnabled,
      sshHost: row.sshHost,
      sshPort: row.sshPort,
      passwordlessSudo: row.passwordlessSudo,
      sshLastCheckedAt: row.sshLastCheckedAt,
      sshLastSuccessAt: row.sshLastSuccessAt,
      agentPreviousVersion: row.agentPreviousVersion,
      pendingUpdateCount: null,
      rebootRequired: null,
      activeOperation: null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }
  }

  listSummaries(): MachineSummary[] {
    const counts = this.incidentCounts()
    return this.listRows().map((row) => this.summary(row, counts.get(row.id) ?? 0))
  }

  getSummary(id: string): MachineSummary {
    const row = this.requireRow(id)
    return this.summary(row, this.activeIncidentCount(id))
  }

  detail(id: string): MachineDetail {
    const row = this.requireRow(id)
    const summary = this.summary(row, this.activeIncidentCount(id))
    const inventoryRow = this.db
      .select()
      .from(machineInventory)
      .where(eq(machineInventory.machineId, id))
      .orderBy(desc(machineInventory.collectedAt))
      .limit(1)
      .get()
    const updatesRow = this.db
      .select()
      .from(machineUpdates)
      .where(eq(machineUpdates.machineId, id))
      .get()
    const interfaceRows = this.db
      .select()
      .from(networkInterfaces)
      .where(eq(networkInterfaces.machineId, id))
      .orderBy(networkInterfaces.name)
      .all()
    const serviceRows = this.db
      .select()
      .from(services)
      .where(eq(services.machineId, id))
      .orderBy(services.name)
      .all()
    const containerRows = this.db
      .select()
      .from(containers)
      .where(eq(containers.machineId, id))
      .orderBy(containers.name)
      .all()
    const eventRows = this.db
      .select()
      .from(availabilityEvents)
      .where(eq(availabilityEvents.machineId, id))
      .orderBy(desc(availabilityEvents.at))
      .limit(50)
      .all()

    const inventory = inventoryRow
      ? ({
          hardware: inventoryRow.hardware,
          system: inventoryRow.system,
          collectedAt: inventoryRow.collectedAt,
        } as Inventory)
      : null

    return {
      ...summary,
      notes: row.notes,
      unreachableAfterSeconds: row.unreachableAfterSeconds,
      offlineAfterSeconds: row.offlineAfterSeconds,
      incidentGraceSeconds: row.incidentGraceSeconds,
      inventory,
      tailscale: (inventoryRow?.tailscale as TailscaleInfo | null) ?? null,
      interfaces: interfaceRows.map((iface) => this.interfaceDto(iface)),
      services: serviceRows.map((service) => this.serviceDto(service)),
      containers: containerRows.map((container) => this.containerDto(container)),
      recentEvents: eventRows.map((event) => this.eventDto(event)),
      pendingUpdates: updatesRow
        ? ({
            pendingCount: updatesRow.pendingCount,
            securityCount: updatesRow.securityCount,
            rebootRequired: updatesRow.rebootRequired,
            checkedAt: updatesRow.checkedAt,
            detail: updatesRow.detail,
          } satisfies UpdatesDTO)
        : null,
      agentUpdateAvailable: row.agentUpdateAvailable,
      management: {
        enabled: row.managementEnabled,
        host: row.sshHost,
        port: row.sshPort ?? 22,
        username: row.sshUsername,
        credentialRef: row.sshCredentialRef,
        network: row.managementNetwork,
        hostKeyFingerprint: row.sshHostKeyFingerprint,
        hostKeyApproved: row.hostKeyStatus === 'approved',
        passwordlessSudo: row.passwordlessSudo,
        lastCheckedAt: row.sshLastCheckedAt,
        lastSuccessAt: row.sshLastSuccessAt,
        capabilities: (row.managementCapabilities ?? {}) as Record<string, boolean | string | null>,
      },
      actions: [],
      authorizations: [],
      wol: null,
      recentOperations: [],
      availableAgentReleases: [],
      latestAgentRelease: null,
    }
  }

  update(
    id: string,
    patch: Partial<{
      displayName: string
      category: string
      availabilityPolicy: string
      provider: string | null
      tags: string[]
      notes: string | null
      unreachableAfterSeconds: number
      offlineAfterSeconds: number
      incidentGraceSeconds: number
      maintenanceUntil: number | null
      incidentsMuted: boolean
      monitoringEnabled: boolean
    }>,
  ): MachineSummary {
    const row = this.requireRow(id)
    const values: Partial<typeof machines.$inferInsert> = { updatedAt: Date.now() }
    if (patch.displayName !== undefined) values.displayName = patch.displayName
    if (patch.category !== undefined) values.category = patch.category
    if (patch.availabilityPolicy !== undefined) values.availabilityPolicy = patch.availabilityPolicy
    if (patch.provider !== undefined) values.provider = patch.provider
    if (patch.tags !== undefined) values.tags = patch.tags
    if (patch.notes !== undefined) values.notes = patch.notes
    if (patch.unreachableAfterSeconds !== undefined) {
      values.unreachableAfterSeconds = patch.unreachableAfterSeconds
    }
    if (patch.offlineAfterSeconds !== undefined)
      values.offlineAfterSeconds = patch.offlineAfterSeconds
    if (patch.incidentGraceSeconds !== undefined)
      values.incidentGraceSeconds = patch.incidentGraceSeconds
    if (patch.incidentsMuted !== undefined) values.incidentsMuted = patch.incidentsMuted
    if (patch.maintenanceUntil !== undefined) values.maintenanceUntil = patch.maintenanceUntil
    if (patch.monitoringEnabled !== undefined) values.monitoringEnabled = patch.monitoringEnabled

    if (patch.availabilityPolicy === 'maintenance') {
      values.status = 'maintenance'
      values.lastStatusChangeAt = Date.now()
    } else if (row.availabilityPolicy === 'maintenance' && patch.availabilityPolicy !== undefined) {
      values.status =
        row.lastHeartbeatAt && Date.now() - row.lastHeartbeatAt < 60_000 ? 'online' : 'offline'
      values.lastStatusChangeAt = Date.now()
    }
    if (patch.monitoringEnabled === false) {
      values.status = 'disabled'
      values.lastStatusChangeAt = Date.now()
    } else if (patch.monitoringEnabled === true && row.status === 'disabled') {
      values.status = 'offline'
      values.lastStatusChangeAt = Date.now()
    }

    this.db.update(machines).set(values).where(eq(machines.id, id)).run()
    const updated = this.requireRow(id)
    if (values.status && values.status !== row.status) {
      this.recordEvent(id, `machine.${values.status}`, row.status, values.status, {
        reason: 'administrator-action',
      })
    }
    this.bus.emit('machine.changed', { machineId: id })
    return this.summary(updated, this.activeIncidentCount(id))
  }

  approve(id: string): void {
    const row = this.requireRow(id)
    const nextStatus = row.status === 'pending' ? 'offline' : row.status
    this.db
      .update(machines)
      .set({
        monitoringEnabled: true,
        status: nextStatus,
        lastStatusChangeAt: nextStatus === row.status ? row.lastStatusChangeAt : Date.now(),
        updatedAt: Date.now(),
      })
      .where(eq(machines.id, id))
      .run()
    this.recordEvent(id, 'machine.approved', row.status, nextStatus, {})
    this.bus.emit('machine.changed', { machineId: id })
  }

  remove(id: string): void {
    this.requireRow(id)
    this.db.transaction((tx) => {
      // These tables do not cascade on machine deletion (or intentionally keep
      // orphan-prone text references), so remove their machine-scoped rows
      // explicitly before the machine row cascades everything else.
      tx.delete(latencyRollups)
        .where(or(eq(latencyRollups.sourceMachineId, id), eq(latencyRollups.targetMachineId, id)))
        .run()
      tx.delete(provisioningJobs).where(eq(provisioningJobs.machineId, id)).run()
      tx.delete(enrollmentTokens)
        .where(or(eq(enrollmentTokens.machineId, id), eq(enrollmentTokens.usedByMachineId, id)))
        .run()
      tx.delete(machines).where(eq(machines.id, id)).run()
    })
    this.bus.emit('machine.removed', { machineId: id })
  }

  activeIncidentCount(machineId: string): number {
    const row = this.db
      .select({ value: count() })
      .from(incidents)
      .where(
        and(eq(incidents.machineId, machineId), inArray(incidents.status, [...ACTIVE_STATUSES])),
      )
      .get()
    return row?.value ?? 0
  }

  recordEvent(
    machineId: string,
    type: string,
    fromStatus: string | null,
    toStatus: string | null,
    details: Record<string, unknown> | null,
    at = Date.now(),
  ): number {
    const result = this.db
      .insert(availabilityEvents)
      .values({ machineId, type, fromStatus, toStatus, at, details })
      .returning({ id: availabilityEvents.id })
      .get()
    if (result) this.bus.emit('availability.event', { eventId: result.id })
    return result?.id ?? 0
  }

  markOnlineFromPresence(id: string, at: number): void {
    const row = this.getRow(id)
    if (!row) return
    const nextStatus =
      row.status === 'disabled' || row.status === 'maintenance' ? row.status : 'online'
    const values: Partial<typeof machines.$inferInsert> = {
      lastSeenAt: at,
      lastHeartbeatAt: at,
      updatedAt: at,
    }
    if (nextStatus !== row.status) {
      values.status = nextStatus
      values.lastStatusChangeAt = at
    }
    if (!row.firstSeenAt) values.firstSeenAt = at
    this.db.update(machines).set(values).where(eq(machines.id, id)).run()
    if (nextStatus !== row.status) {
      const type =
        nextStatus === 'online'
          ? row.status === 'offline' || row.status === 'unreachable'
            ? 'machine.recovered'
            : 'machine.online'
          : `machine.${nextStatus}`
      this.recordEvent(id, type, row.status, nextStatus, { source: 'authenticated-heartbeat' })
      this.bus.emit('machine.changed', { machineId: id })
    }
  }

  recordAnnouncement(
    id: string,
    announcement: {
      bootId: string
      sessionId: string
      hostname: string
      agentVersion: string
      protocolVersion: number
      capabilities?: string[]
      os: {
        distribution: string
        distributionVersion: string
        kernel: string
        arch: string
        platform?: string
      }
    },
    at: number,
  ): void {
    const row = this.requireRow(id)
    const capabilities = (announcement.capabilities ?? []).slice(0, 64)
    const explicitPlatform = normalizePlatform(announcement.os.platform)
    const platform =
      explicitPlatform ??
      (capabilities.includes(PLATFORM_WINDOWS_CAPABILITY) ||
      looksLikeWindowsOs(announcement.os.distribution)
        ? 'windows'
        : (normalizePlatform(row.platform) ?? 'linux'))
    const bootChanged = row.bootId !== null && row.bootId !== announcement.bootId
    const sessionChanged = row.sessionId !== null && row.sessionId !== announcement.sessionId
    this.db
      .update(machines)
      .set({
        bootId: announcement.bootId,
        sessionId: announcement.sessionId,
        hostname: announcement.hostname,
        agentVersion: announcement.agentVersion,
        protocolVersion: announcement.protocolVersion,
        capabilities,
        platform,
        os: announcement.os.distribution,
        osVersion: announcement.os.distributionVersion,
        kernel: announcement.os.kernel,
        architecture:
          normalizeMachineArchitecture(announcement.os.arch, platform) ?? announcement.os.arch,
        lastSeenAt: at,
        updatedAt: at,
      })
      .where(eq(machines.id, id))
      .run()
    if (bootChanged) {
      this.recordEvent(id, 'machine.rebooted', row.status, row.status, {
        previousBootId: row.bootId,
        bootId: announcement.bootId,
      })
    } else if (sessionChanged) {
      this.recordEvent(id, 'agent.restarted', row.status, row.status, {
        previousSessionId: row.sessionId,
        sessionId: announcement.sessionId,
      })
    }
    this.bus.emit('machine.changed', { machineId: id })
  }

  transition(id: string, status: string, reason: string): void {
    const row = this.requireRow(id)
    if (row.status === status) return
    const at = Date.now()
    this.db
      .update(machines)
      .set({ status, lastStatusChangeAt: at, updatedAt: at })
      .where(eq(machines.id, id))
      .run()
    const type =
      status === 'offline'
        ? 'machine.offline'
        : status === 'unreachable'
          ? 'machine.unreachable'
          : status === 'online'
            ? 'machine.recovered'
            : `machine.${status}`
    this.recordEvent(id, type, row.status, status, { reason }, at)
    this.logger.info('machine.transition', { machineId: id, from: row.status, to: status, reason })
    this.bus.emit('machine.changed', { machineId: id })
  }

  isExpectedOffline(row: MachineRow, graceSeconds: number): boolean {
    void graceSeconds
    if (row.status === 'disabled' || row.status === 'maintenance' || row.status === 'pending')
      return true
    if (row.maintenanceUntil && row.maintenanceUntil > Date.now()) return true
    if (row.availabilityPolicy !== 'always-online') return true
    if (row.category === 'development-workstation') return true
    return false
  }

  eventDto(row: typeof availabilityEvents.$inferSelect): AvailabilityEventDTO {
    return {
      id: row.id,
      machineId: row.machineId,
      type: row.type,
      fromStatus: row.fromStatus,
      toStatus: row.toStatus,
      at: row.at,
      details: row.details,
    }
  }

  interfaceDto(row: typeof networkInterfaces.$inferSelect): NetworkInterfaceDTO {
    return {
      id: 0,
      machineId: row.machineId,
      name: row.name,
      classification: row.classification,
      displayName: row.displayName,
      description: row.description,
      mac: row.mac,
      mtu: row.mtu,
      addresses: row.addresses ?? [],
      speedMbps: row.speedMbps,
      linkUp: row.linkUp,
      monitored: row.monitored,
      accounting: row.accounting,
      lastSeenAt: row.lastSeenAt,
    }
  }

  serviceDto(row: typeof services.$inferSelect): ServiceDTO {
    return {
      machineId: row.machineId,
      name: row.name,
      description: row.description,
      loadState: row.loadState,
      activeState: row.activeState,
      subState: row.subState,
      unitFileState: row.unitFileState,
      failed: row.failed,
      lastChangedAt: row.lastChangedAt,
      monitored: row.monitored,
      ignored: row.ignored,
      updatedAt: row.updatedAt,
    }
  }

  containerDto(row: typeof containers.$inferSelect): ContainerDTO {
    return {
      id: row.containerId,
      machineId: row.machineId,
      name: row.name,
      image: row.image,
      state: row.state,
      status: row.status,
      health: row.health,
      restartCount: row.restartCount,
      cpuPct: row.cpuPct,
      memoryBytes: row.memoryBytes,
      memoryLimitBytes: row.memoryLimitBytes,
      networkRxBytes: row.networkRxBytes,
      networkTxBytes: row.networkTxBytes,
      blockReadBytes: row.blockReadBytes,
      blockWriteBytes: row.blockWriteBytes,
      createdAt: row.createdAt,
      startedAt: row.startedAt,
      updatedAt: row.updatedAt,
    }
  }
}

export class MachineNotFoundError extends Error {
  override name = 'MachineNotFoundError'
}
