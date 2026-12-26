import type { AppDatabase } from '@monitoring/database'
import {
  agentReleases,
  alertRules,
  containers,
  latencyCurrent,
  latencyTargets,
  machines,
  maintenanceSuppressions,
  services,
  syntheticMonitors,
  telemetrySnapshots,
} from '@monitoring/database'
import type { AlertRuleDTO } from '@monitoring/protocol'
import {
  DEFAULT_AVAILABILITY,
  formatDuration,
  type Resolution,
  SEVERITY_RANK,
} from '@monitoring/shared'
import { and, avg, count, desc, eq, gt, gte, inArray, isNull, max, min } from 'drizzle-orm'
import type { AppConfig } from '../config.ts'
import { changesOf } from '../db-utils.ts'
import type { Logger } from '../logger.ts'
import type { IncidentService } from './incidents.ts'
import type { MachineRow, MachineService } from './machines.ts'
import { resolvePlatform } from './platform.ts'
import type { QuotaService } from './quotas.ts'
import { normalizeArch } from './releases.ts'

type RuleRow = typeof alertRules.$inferSelect

interface Breach {
  conditionKey: string
  machineId: string | null
  monitorId?: string | null
  title: string
  message: string
  severity?: AlertRuleDTO['severity']
  context?: Record<string, unknown> | null
}

export class AlertEngine {
  private timer: ReturnType<typeof setInterval> | null = null
  private running = false
  private startedAt = 0

  constructor(
    private readonly db: AppDatabase,
    _config: AppConfig,
    private readonly machinesService: MachineService,
    private readonly incidents: IncidentService,
    private readonly quotas: QuotaService,
    private readonly logger: Logger,
  ) {}

  start(): void {
    if (this.timer) return
    this.startedAt = Date.now()
    this.timer = setInterval(() => void this.evaluate(), 15_000)
    this.timer.unref?.()
    setTimeout(() => void this.evaluate(), 30_000).unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  rules(): AlertRuleDTO[] {
    return this.db
      .select()
      .from(alertRules)
      .orderBy(alertRules.name)
      .all()
      .map((rule) => this.ruleDto(rule))
  }

  updateRule(
    id: string,
    patch: Partial<{
      name: string
      enabled: boolean
      severity: 'info' | 'warning' | 'critical'
      threshold: number | null
      durationSeconds: number
      cooldownSeconds: number
      recoveryThreshold: number | null
      machineSelector: Record<string, unknown>
      maintenanceWindows: Array<Record<string, unknown>>
      destinationIds: string[]
    }>,
  ): AlertRuleDTO | null {
    const result = this.db
      .update(alertRules)
      .set({ ...patch, updatedAt: Date.now() })
      .where(eq(alertRules.id, id))
      .run()
    if (changesOf(result) === 0) return null
    const rule = this.db.select().from(alertRules).where(eq(alertRules.id, id)).get()
    return rule ? this.ruleDto(rule) : null
  }

  ruleDto(rule: RuleRow): AlertRuleDTO {
    return {
      id: rule.id,
      name: rule.name,
      kind: rule.kind as AlertRuleDTO['kind'],
      enabled: rule.enabled,
      severity: rule.severity as AlertRuleDTO['severity'],
      threshold: rule.threshold,
      comparator: rule.comparator,
      durationSeconds: rule.durationSeconds,
      cooldownSeconds: rule.cooldownSeconds,
      recoveryThreshold: rule.recoveryThreshold,
      machineSelector: (rule.machineSelector as AlertRuleDTO['machineSelector']) ?? {},
      maintenanceWindows: (rule.maintenanceWindows as AlertRuleDTO['maintenanceWindows']) ?? [],
      destinationIds: (rule.destinationIds as string[]) ?? [],
      createdAt: rule.createdAt,
      updatedAt: rule.updatedAt,
    }
  }

  async evaluate(now = Date.now()): Promise<void> {
    if (this.running) return
    if (now - this.startedAt < 20_000) return
    this.running = true
    try {
      const rules = this.db.select().from(alertRules).where(eq(alertRules.enabled, true)).all()
      const suppressed = new Set(
        this.db
          .select({ machineId: maintenanceSuppressions.machineId })
          .from(maintenanceSuppressions)
          .where(
            and(isNull(maintenanceSuppressions.releasedAt), gt(maintenanceSuppressions.until, now)),
          )
          .all()
          .map((row) => row.machineId),
      )
      for (const rule of rules) {
        if (this.inMaintenanceWindow(rule, now)) continue
        const selected = this.selectMachines(rule).filter((machine) => !suppressed.has(machine.id))
        const breaches = await this.evaluateRule(rule, selected, now)
        const breachKeys = new Set(breaches.map((breach) => breach.conditionKey))
        for (const breach of breaches) {
          this.incidents.raise({
            ruleId: rule.id,
            machineId: breach.machineId,
            monitorId: breach.monitorId ?? null,
            kind: rule.kind,
            severity: breach.severity ?? (rule.severity as AlertRuleDTO['severity']),
            title: breach.title,
            message: breach.message,
            conditionKey: breach.conditionKey,
            context: breach.context ?? null,
            cooldownSeconds: rule.cooldownSeconds,
            destinationIds: (rule.destinationIds as string[]) ?? [],
          })
        }
        const active = this.incidents
          .list({ limit: 500 })
          .filter(
            (incident) =>
              incident.ruleId === rule.id &&
              (incident.status === 'open' || incident.status === 'acknowledged'),
          )
        for (const incident of active) {
          if (incident.machineId && suppressed.has(incident.machineId)) continue
          if (!breachKeys.has(incident.conditionKey)) {
            const elapsed = Math.max(0, Math.round((now - incident.startedAt) / 1000))
            this.incidents.resolve(
              incident.conditionKey,
              `Condition recovered after ${formatDuration(elapsed)}`,
            )
          }
        }
      }
    } catch (error) {
      this.logger.error('alerts.evaluate.failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    } finally {
      this.running = false
    }
  }

  private downgradeSeverity(severity: AlertRuleDTO['severity']): AlertRuleDTO['severity'] {
    if (SEVERITY_RANK[severity] > SEVERITY_RANK.warning) return 'warning'
    if (SEVERITY_RANK[severity] > SEVERITY_RANK.info) return 'info'
    return 'info'
  }

  private async evaluateRule(
    rule: RuleRow,
    selected: MachineRow[],
    now: number,
  ): Promise<Breach[]> {
    const breaches: Breach[] = []
    const threshold = rule.threshold
    const recovery = rule.recoveryThreshold ?? (threshold !== null ? threshold - 5 : null)
    const activeKeys = new Set(
      this.incidents
        .active()
        .filter((incident) => incident.ruleId === rule.id)
        .map((incident) => incident.conditionKey),
    )

    switch (rule.kind) {
      case 'machine-unavailable': {
        for (const machine of selected) {
          if (this.machinesService.isExpectedOffline(machine, 0)) continue
          if (machine.status !== 'offline' && machine.status !== 'unreachable') continue
          const silence = machine.lastHeartbeatAt ? (now - machine.lastHeartbeatAt) / 1000 : null
          const unavailableFor = (now - (machine.lastStatusChangeAt ?? now)) / 1000
          const outOfStandard =
            Math.max(
              machine.incidentGraceSeconds || DEFAULT_AVAILABILITY.incidentGraceSeconds,
              machine.offlineAfterSeconds || DEFAULT_AVAILABILITY.offlineAfterSeconds,
              rule.durationSeconds,
            ) || DEFAULT_AVAILABILITY.incidentGraceSeconds
          const observedSilence = silence ?? unavailableFor
          if (observedSilence < outOfStandard) continue
          const severity =
            observedSilence < outOfStandard * 2
              ? this.downgradeSeverity(rule.severity as AlertRuleDTO['severity'])
              : (rule.severity as AlertRuleDTO['severity'])
          breaches.push({
            conditionKey: `machine-unavailable:${machine.id}`,
            machineId: machine.id,
            severity,
            title: `${machine.displayName} is unexpectedly unavailable`,
            message: `${machine.displayName} has not sent a heartbeat for ${formatDuration(Math.round(observedSilence))} (standard resolution time ${formatDuration(Math.round(outOfStandard))}). No cause is inferred.`,
            context: {
              status: machine.status,
              lastHeartbeatAt: machine.lastHeartbeatAt,
              silenceSeconds: silence === null ? null : Math.round(silence),
              standardResolutionSeconds: Math.round(outOfStandard),
            },
          })
        }
        break
      }
      case 'cpu-high':
      case 'memory-high': {
        if (threshold === null) break
        const duration = rule.durationSeconds
        if (duration <= 0) {
          for (const machine of selected) {
            const value = rule.kind === 'cpu-high' ? machine.cpuPct : machine.memoryPct
            if (value === null) continue
            const key = `${rule.kind}:${machine.id}`
            if (value > threshold || (activeKeys.has(key) && value > (recovery ?? threshold))) {
              breaches.push({
                conditionKey: key,
                machineId: machine.id,
                title: `${machine.displayName} ${rule.kind === 'cpu-high' ? 'CPU' : 'memory'} usage`,
                message: `Current ${rule.kind === 'cpu-high' ? 'CPU' : 'memory'} usage is ${value.toFixed(1)}%.`,
                context: { value },
              })
            }
          }
          break
        }
        const since = now - duration * 1000
        const rows = this.db
          .select({
            machineId: telemetrySnapshots.machineId,
            average:
              rule.kind === 'cpu-high'
                ? avg(telemetrySnapshots.cpuPct)
                : avg(telemetrySnapshots.memoryUsedBytes),
            samples: count(),
            first: min(telemetrySnapshots.observedAt),
            last: max(telemetrySnapshots.observedAt),
            total:
              rule.kind === 'memory-high'
                ? max(telemetrySnapshots.memoryTotalBytes)
                : max(telemetrySnapshots.cpuPct),
          })
          .from(telemetrySnapshots)
          .where(
            and(
              gte(telemetrySnapshots.observedAt, since),
              selected.length
                ? inArray(
                    telemetrySnapshots.machineId,
                    selected.map((m) => m.id),
                  )
                : undefined,
            ),
          )
          .groupBy(telemetrySnapshots.machineId)
          .all()
        const byId = new Map(selected.map((machine) => [machine.id, machine]))
        for (const row of rows) {
          const machine = byId.get(row.machineId)
          if (!machine) continue
          const average = Number(row.average ?? 0)
          const total = Number(row.total ?? 0)
          const samples = Number(row.samples)
          const value = rule.kind === 'cpu-high' ? average : total > 0 ? (average / total) * 100 : 0
          const enoughSamples = samples >= Math.max(3, Math.floor(duration / 30))
          const key = `${rule.kind}:${machine.id}`
          if (
            enoughSamples &&
            (value > threshold || (activeKeys.has(key) && value > (recovery ?? threshold)))
          ) {
            breaches.push({
              conditionKey: key,
              machineId: machine.id,
              title: `${machine.displayName} sustained ${rule.kind === 'cpu-high' ? 'high CPU' : 'high memory'}`,
              message: `Average ${rule.kind === 'cpu-high' ? 'CPU' : 'memory'} over ${duration}s was ${value.toFixed(1)}% (${samples} samples).`,
              context: { average: value, samples },
            })
          }
        }
        break
      }
      case 'filesystem-low': {
        if (threshold === null) break
        for (const machine of selected) {
          if (machine.storagePct === null) continue
          const key = `filesystem-low:${machine.id}`
          if (
            machine.storagePct > threshold ||
            (activeKeys.has(key) && machine.storagePct > (recovery ?? threshold))
          ) {
            breaches.push({
              conditionKey: key,
              machineId: machine.id,
              title: `${machine.displayName} filesystem capacity low`,
              message: `Aggregate filesystem usage is ${machine.storagePct.toFixed(1)}%.`,
              context: { storagePct: machine.storagePct },
            })
          }
        }
        break
      }
      case 'temperature-high': {
        if (threshold === null) break
        for (const machine of selected) {
          const latest = this.db
            .select({ temperature: telemetrySnapshots.temperatureMaxC })
            .from(telemetrySnapshots)
            .where(eq(telemetrySnapshots.machineId, machine.id))
            .orderBy(desc(telemetrySnapshots.observedAt))
            .limit(1)
            .get()
          const value = latest?.temperature ?? null
          if (value === null) continue
          const key = `temperature-high:${machine.id}`
          if (value > threshold || (activeKeys.has(key) && value > (recovery ?? threshold))) {
            breaches.push({
              conditionKey: key,
              machineId: machine.id,
              title: `${machine.displayName} temperature high`,
              message: `Observed temperature is ${value.toFixed(1)}°C.`,
              context: { temperature: value },
            })
          }
        }
        break
      }
      case 'service-failed': {
        const rows = this.db
          .select()
          .from(services)
          .where(
            and(
              eq(services.failed, true),
              eq(services.monitored, true),
              eq(services.ignored, false),
              selected.length
                ? inArray(
                    services.machineId,
                    selected.map((m) => m.id),
                  )
                : undefined,
            ),
          )
          .all()
        for (const service of rows) {
          breaches.push({
            conditionKey: `service-failed:${service.machineId}:${service.name}`,
            machineId: service.machineId,
            title: `Service ${service.name} failed`,
            message: `${service.name} is ${service.activeState}/${service.subState}.`,
            context: { service: service.name, activeState: service.activeState },
          })
        }
        break
      }
      case 'container-unhealthy': {
        const rows = this.db
          .select()
          .from(containers)
          .where(
            selected.length
              ? inArray(
                  containers.machineId,
                  selected.map((m) => m.id),
                )
              : undefined,
          )
          .all()
          .filter((container) => container.health === 'unhealthy')
        for (const container of rows) {
          breaches.push({
            conditionKey: `container-unhealthy:${container.machineId}:${container.containerId}`,
            machineId: container.machineId,
            title: `Container ${container.name} unhealthy`,
            message: `${container.name} (${container.image}) reports an unhealthy status.`,
            context: { containerId: container.containerId },
          })
        }
        break
      }
      case 'network-quota': {
        for (const group of this.quotas.list(now)) {
          if (!group.monthlyOutboundLimitBytes) continue
          const limitPct = threshold ?? group.softThresholdPct
          if (group.utilizationPct !== null && group.utilizationPct > limitPct) {
            breaches.push({
              conditionKey: `network-quota:${group.id}`,
              machineId: null,
              title: `Network quota ${group.name} at ${group.utilizationPct.toFixed(1)}%`,
              message: `Outbound usage is ${(group.monthTxBytes / 1e9).toFixed(1)} GB against a ${(group.monthlyOutboundLimitBytes / 1e9).toFixed(1)} GB quota.${group.incomplete ? ' Measurements are incomplete for this period.' : ''}`,
              context: { groupId: group.id, utilizationPct: group.utilizationPct },
            })
          }
        }
        break
      }
      case 'agent-outdated': {
        const releases = this.db
          .select()
          .from(agentReleases)
          .orderBy(agentReleases.buildTimestamp)
          .all()
        const thresholdDays = rule.threshold ?? 30
        for (const machine of selected) {
          if (!machine.agentVersion) continue
          const platform = resolvePlatform({
            platform: machine.platform,
            os: machine.os,
            capabilities: machine.capabilities,
          })
          const arch = normalizeArch(machine.architecture)
          const latest = releases
            .filter((release) => release.platform === platform && release.arch === arch)
            .at(-1)
          if (!latest) continue
          if (now - latest.buildTimestamp < thresholdDays * 86_400_000) continue
          if (machine.agentVersion === latest.version) continue
          breaches.push({
            conditionKey: `agent-outdated:${machine.id}`,
            machineId: machine.id,
            title: `${machine.displayName} agent is outdated`,
            message: `Installed agent ${machine.agentVersion}; latest is ${latest.version}.`,
            context: {
              installed: machine.agentVersion,
              latest: latest.version,
              platform,
              architecture: arch,
            },
          })
        }
        break
      }
      case 'http-monitor':
      case 'certificate-expiring': {
        const monitors = this.db.select().from(syntheticMonitors).all()
        for (const monitor of monitors) {
          if (!monitor.enabled || monitor.maintenance) continue
          if (rule.kind === 'http-monitor') {
            if (monitor.status !== 'down') continue
            breaches.push({
              conditionKey: `monitor-down:${monitor.id}`,
              machineId: monitor.machineId,
              monitorId: monitor.id,
              title: `Monitor ${monitor.name} is down`,
              message: monitor.lastError ?? `${monitor.name} failed its configured check.`,
              context: { monitorId: monitor.id, target: monitor.target },
            })
          } else if (monitor.tlsExpiresAt !== null) {
            const days = (monitor.tlsExpiresAt - now) / 86_400_000
            if (days <= (rule.threshold ?? 14)) {
              breaches.push({
                conditionKey: `certificate-expiring:${monitor.id}`,
                machineId: monitor.machineId,
                monitorId: monitor.id,
                title: `Certificate for ${monitor.name} expires in ${Math.max(0, Math.floor(days))} days`,
                message: `TLS certificate for ${monitor.target} expires at ${new Date(monitor.tlsExpiresAt).toISOString()}.`,
                context: { tlsExpiresAt: monitor.tlsExpiresAt },
              })
            }
          }
        }
        break
      }
      case 'latency-high':
      case 'packet-loss-high':
      case 'connectivity-down':
      case 'tailscale-relayed':
        breaches.push(...this.evaluateLatency(rule, threshold, now))
        break
      case 'backup-failed':
        break
      default:
        break
    }
    return breaches
  }

  private evaluateLatency(rule: RuleRow, threshold: number | null, now: number): Breach[] {
    const breaches: Breach[] = []
    const targets = this.db
      .select()
      .from(latencyTargets)
      .where(eq(latencyTargets.enabled, true))
      .all()
    const offlineTargets = new Set(
      this.db
        .select({ id: machines.id, status: machines.status })
        .from(machines)
        .all()
        .filter(
          (machine) =>
            machine.status === 'offline' ||
            machine.status === 'disabled' ||
            machine.status === 'maintenance' ||
            machine.status === 'pending',
        )
        .map((machine) => machine.id),
    )
    const names = new Map(
      this.db
        .select({ id: machines.id, name: machines.displayName })
        .from(machines)
        .all()
        .map((machine) => [machine.id, machine.name]),
    )
    const since = now - Math.max(60, rule.durationSeconds) * 1000
    const measurements = this.db
      .select()
      .from(latencyCurrent)
      .where(gte(latencyCurrent.lastAttemptAt, since))
      .all()
    for (const target of targets) {
      if (offlineTargets.has(target.targetMachineId)) continue
      const rows = measurements.filter(
        (row) =>
          row.sourceMachineId === target.sourceMachineId &&
          row.targetMachineId === target.targetMachineId &&
          row.method === target.method,
      )
      if (!rows.length) continue
      const latest = rows.sort(
        (left, right) => (right.lastAttemptAt ?? 0) - (left.lastAttemptAt ?? 0),
      )[0]
      if (!latest) continue
      const sourceName = names.get(target.sourceMachineId) ?? target.sourceMachineId
      const targetName = names.get(target.targetMachineId) ?? target.targetMachineId
      const key = `latency:${target.sourceMachineId}:${target.targetMachineId}:${target.method}`
      if (
        rule.kind === 'latency-high' &&
        latest.avgRttMs !== null &&
        latest.avgRttMs > (threshold ?? 100)
      ) {
        breaches.push({
          conditionKey: `latency-high:${key}`,
          machineId: target.targetMachineId,
          title: `High latency from ${sourceName} to ${targetName}`,
          message: `Average RTT is ${latest.avgRttMs.toFixed(1)} ms, above the configured threshold.`,
          context: { sourceMachineId: target.sourceMachineId, method: target.method },
        })
      }
      if (
        rule.kind === 'packet-loss-high' &&
        latest.packetLossPct !== null &&
        latest.packetLossPct > (threshold ?? 20)
      ) {
        breaches.push({
          conditionKey: `packet-loss:${key}`,
          machineId: target.targetMachineId,
          title: `Packet loss from ${sourceName} to ${targetName}`,
          message: `${latest.packetLossPct.toFixed(1)}% packet loss over ${latest.probeCount} probes.`,
          context: { sourceMachineId: target.sourceMachineId, method: target.method },
        })
      }
      if (rule.kind === 'connectivity-down' && latest.reachable === false) {
        breaches.push({
          conditionKey: `connectivity-down:${key}`,
          machineId: target.targetMachineId,
          title: `Connectivity lost from ${sourceName} to ${targetName}`,
          message:
            latest.error ?? 'The source machine cannot reach the target over the approved path.',
          context: { sourceMachineId: target.sourceMachineId, method: target.method },
        })
      }
      if (rule.kind === 'tailscale-relayed' && latest.relayed === true) {
        breaches.push({
          conditionKey: `tailscale-relayed:${key}`,
          machineId: target.targetMachineId,
          title: `Tailscale is relaying between ${sourceName} and ${targetName}`,
          message: 'The connection is currently using a Tailscale relay instead of a direct path.',
          context: { sourceMachineId: target.sourceMachineId },
        })
      }
    }
    return breaches
  }

  private selectMachines(rule: RuleRow): MachineRow[] {
    const selector =
      (rule.machineSelector as {
        machineIds?: string[]
        tags?: string[]
        categories?: string[]
        providers?: string[]
      }) ?? {}
    return this.db
      .select()
      .from(machines)
      .all()
      .filter((machine) => {
        if (machine.status === 'disabled' || machine.status === 'maintenance') return false
        if (selector.machineIds?.length && !selector.machineIds.includes(machine.id)) return false
        if (selector.categories?.length && !selector.categories.includes(machine.category))
          return false
        if (selector.providers?.length && !selector.providers.includes(machine.provider ?? ''))
          return false
        if (selector.tags?.length) {
          const tags = (machine.tags as string[]) ?? []
          if (!selector.tags.some((tag) => tags.includes(tag))) return false
        }
        return true
      })
  }

  private inMaintenanceWindow(rule: RuleRow, now: number): boolean {
    const windows =
      (rule.maintenanceWindows as Array<{
        days: number[]
        startMinute: number
        endMinute: number
      }>) ?? []
    if (!windows.length) return false
    const date = new Date(now)
    const day = date.getUTCDay()
    const minute = date.getUTCHours() * 60 + date.getUTCMinutes()
    return windows.some((window) => {
      if (window.days.length && !window.days.includes(day)) return false
      if (window.startMinute <= window.endMinute) {
        return minute >= window.startMinute && minute < window.endMinute
      }
      return minute >= window.startMinute || minute < window.endMinute
    })
  }
}

export type { Resolution }
