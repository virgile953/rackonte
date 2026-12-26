import type { AppDatabase } from '@monitoring/database'
import { session as authSession, user as authUser, availabilityEvents } from '@monitoring/database'
import type { AgentMessage, LatencyPlanTarget, ServerToAgentMessage } from '@monitoring/protocol'
import {
  AGENT_MESSAGE_MAX_BYTES,
  AgentMessageSchema,
  DASHBOARD_MESSAGE_MAX_BYTES,
  DashboardClientMessageSchema,
  encodeServerMessage,
  serverHello,
  serverLatencyPlan,
  serverRevoked,
} from '@monitoring/protocol'
import { PROTOCOL_VERSION } from '@monitoring/shared'
import { eq } from 'drizzle-orm'
import type { EventBus } from './events.ts'
import type { Logger } from './logger.ts'
import { AgentSessionStore } from './realtime/agent-sessions.ts'
import { recordAnnouncedInterfaces } from './realtime/announced-interfaces.ts'
import { announcementRejection } from './realtime/announcement-policy.ts'
import { consumeRateLimit, parseJsonFrame } from './realtime/rate-limit.ts'
import { MAX_QUEUED_BYTES, safeSend } from './realtime/send.ts'
import type { AgentSocketData, DashboardSocketData, SocketData } from './realtime/types.ts'
import type { AgentCommandService } from './services/agent-commands.ts'
import type { AgentConfigurationService } from './services/agent-configuration/service.ts'
import type { AgentUpdatesService } from './services/agent-updates/service.ts'
import type { IncidentService } from './services/incidents.ts'
import type { LatencyService } from './services/latency.ts'
import type { MachineService } from './services/machines.ts'
import type { ProvisioningService } from './services/provisioning.ts'
import type { SpeedtestService } from './services/speedtest.ts'
import type { TelemetryService } from './services/telemetry.ts'

export type { AgentSocketData, DashboardSocketData, SocketData } from './realtime/types.ts'

export class RealtimeHub {
  private readonly agentSockets = new Map<string, Bun.ServerWebSocket<AgentSocketData>>()
  private readonly dashboardSockets = new Set<Bun.ServerWebSocket<DashboardSocketData>>()
  private readonly agentSessions: AgentSessionStore
  private unsubscribers: Array<() => void> = []

  constructor(
    private readonly db: AppDatabase,
    private readonly machines: MachineService,
    private readonly agentConfiguration: AgentConfigurationService,
    private readonly telemetry: TelemetryService,
    private readonly incidents: IncidentService,
    private readonly provisioning: ProvisioningService | null,
    private readonly commands: AgentCommandService,
    private readonly latency: LatencyService,
    private readonly speedtests: SpeedtestService,
    private readonly bus: EventBus,
    private readonly logger: Logger,
    private readonly agentUpdates?: AgentUpdatesService,
  ) {
    this.agentSessions = new AgentSessionStore(db)
    this.subscribe()
  }

  /** Constructs the Bun websocket handler shared by the app and agent listeners. */
  handlers(): Bun.WebSocketHandler<SocketData> {
    return {
      open: (ws) => {
        if (ws.data.kind === 'dashboard') {
          this.dashboardSockets.add(ws as unknown as Bun.ServerWebSocket<DashboardSocketData>)
          this.sendDashboard(ws, {
            type: 'hello',
            serverTime: Date.now(),
            protocolVersion: PROTOCOL_VERSION,
            machineCount: this.machines.listSummaries().length,
          })
          this.sendSnapshot(ws)
        } else {
          const agentWs = ws as unknown as Bun.ServerWebSocket<AgentSocketData>
          const current = this.agentSockets.get(agentWs.data.machineId)
          if (current && current !== ws) {
            this.sendAgent(current, {
              type: 'error',
              code: 'machine_mismatch',
              message: 'Connection replaced by a newer agent session',
              fatal: true,
            })
            current.close(4001, 'replaced')
          }
          this.agentSockets.set(agentWs.data.machineId, agentWs)
          setTimeout(() => {
            if (!agentWs.data.announced) {
              this.sendAgent(agentWs, {
                type: 'error',
                code: 'unauthorized',
                message: 'An authenticated announcement is required',
                fatal: true,
              })
              agentWs.close(4002, 'announcement required')
            }
          }, 15_000).unref?.()
        }
      },
      message: (ws, raw) => {
        try {
          if (ws.data.kind === 'agent') this.handleAgentMessage(ws, raw)
          else this.handleDashboardMessage(ws, raw)
        } catch (error) {
          this.logger.error('websocket.message.failed', {
            kind: ws.data.kind,
            error: error instanceof Error ? error.message : String(error),
          })
          if (ws.data.kind === 'agent') {
            this.sendAgent(ws, {
              type: 'error',
              code: 'internal',
              message: 'The server could not process the message',
              fatal: false,
            })
          }
        }
      },
      close: (ws, code, reason) => {
        if (ws.data.kind === 'agent') {
          const agentWs = ws as unknown as Bun.ServerWebSocket<AgentSocketData>
          if (this.agentSockets.get(agentWs.data.machineId) === agentWs) {
            this.agentSockets.delete(agentWs.data.machineId)
            this.commands.onDisconnect(agentWs.data.machineId)
            if (!agentWs.data.shutdown) {
              this.machines.recordEvent(agentWs.data.machineId, 'agent.disconnected', null, null, {
                code,
                reason: reason.toString().slice(0, 200) || null,
              })
            }
          }
        } else {
          this.dashboardSockets.delete(ws as unknown as Bun.ServerWebSocket<DashboardSocketData>)
        }
      },
      drain: () => {},
    }
  }

  sendToAgent(machineId: string, message: ServerToAgentMessage): boolean {
    const socket = this.agentSockets.get(machineId)
    if (!socket) return false
    this.sendAgent(socket, message)
    return true
  }

  disconnectMachine(machineId: string, reason = 'Credential revoked'): void {
    const socket = this.agentSockets.get(machineId)
    if (!socket) return
    this.sendAgent(socket, serverRevoked(reason))
    socket.close(4003, 'revoked')
    this.agentSockets.delete(machineId)
  }

  stop(): void {
    for (const unsubscribe of this.unsubscribers) unsubscribe()
    this.unsubscribers = []
    for (const socket of this.agentSockets.values()) socket.close(1001, 'server shutting down')
    for (const socket of this.dashboardSockets) socket.close(1001, 'server shutting down')
    this.agentSockets.clear()
    this.dashboardSockets.clear()
  }

  broadcastSystemEvent(): void {
    for (const socket of this.dashboardSockets) this.sendSnapshot(socket)
  }

  /**
   * Drops dashboard sockets whose session expired, was revoked, or whose user
   * role changed since the upgrade. Called periodically and after logout events.
   */
  revalidateDashboardSessions(now = Date.now()): void {
    for (const socket of [...this.dashboardSockets]) {
      const row = this.db
        .select({
          sessionUserId: authSession.userId,
          expiresAt: authSession.expiresAt,
          userRole: authUser.role,
          banned: authUser.banned,
          banExpires: authUser.banExpires,
        })
        .from(authSession)
        .innerJoin(authUser, eq(authUser.id, authSession.userId))
        .where(eq(authSession.id, socket.data.sessionId))
        .get()
      const banned = row?.banned && (!row.banExpires || row.banExpires.getTime() > now)
      const valid =
        row !== undefined &&
        row.sessionUserId === socket.data.userId &&
        row.expiresAt.getTime() > now &&
        !banned &&
        (row.userRole ?? 'viewer') === socket.data.role
      if (!valid) {
        socket.close(4001, 'session invalid')
        this.dashboardSockets.delete(socket)
      }
    }
  }

  private subscribe(): void {
    this.unsubscribers.push(
      this.bus.on('telemetry.received', (payload) => {
        const message = {
          type: 'telemetry' as const,
          machineId: payload.machineId,
          receivedAt: payload.receivedAt,
          observedAt: payload.observedAt,
          netRxBps: payload.netRxBps,
          netTxBps: payload.netTxBps,
          snapshot: payload.snapshot,
        }
        for (const socket of this.dashboardSockets) {
          if (socket.data.subscriptions && !socket.data.subscriptions.has(payload.machineId))
            continue
          this.sendDashboard(socket, message)
        }
      }),
      this.bus.on('machine.changed', ({ machineId }) => {
        try {
          const machine = this.machines.getSummary(machineId)
          if (!machine) return
          for (const socket of this.dashboardSockets) {
            this.sendDashboard(socket, { type: 'machine.updated', machine })
          }
        } catch (error) {
          this.logger.warn('websocket.machine_update.failed', {
            machineId,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }),
      this.bus.on('machine.removed', ({ machineId }) => {
        for (const socket of this.dashboardSockets) {
          if (socket.data.subscriptions) socket.data.subscriptions.delete(machineId)
        }
        this.disconnectMachine(machineId, 'Machine removed')
      }),
      this.bus.on('agent.configuration.changed', (payload) => {
        for (const socket of this.dashboardSockets) {
          if (socket.data.subscriptions && !socket.data.subscriptions.has(payload.machineId))
            continue
          this.sendDashboard(socket, {
            type: 'agent-configuration.updated',
            machineId: payload.machineId,
            change: payload.change as never,
            status: payload.status,
            revision: payload.revision,
          })
        }
      }),
      this.bus.on('agent.configuration.summary.changed', () => {
        for (const socket of this.dashboardSockets) {
          this.sendDashboard(socket, {
            type: 'agent-configuration.updated',
            machineId: null,
            change: 'desired',
          })
        }
      }),
      this.bus.on('agent.credential.revoked', ({ machineId }) => {
        this.disconnectMachine(machineId, 'Credential revoked')
      }),
      this.bus.on('auth.session.changed', ({ userId, sessionId }) => {
        for (const socket of [...this.dashboardSockets]) {
          if (socket.data.userId !== userId) continue
          if (sessionId && socket.data.sessionId !== sessionId) continue
          socket.close(4001, 'session invalid')
          this.dashboardSockets.delete(socket)
        }
      }),
      this.bus.on('incident.changed', ({ incidentId }) => {
        const incident = this.incidents.get(incidentId)
        if (!incident) return
        for (const socket of this.dashboardSockets) {
          this.sendDashboard(socket, { type: 'incident.updated', incident })
        }
      }),
      this.bus.on('availability.event', ({ eventId }) => {
        const row = this.db
          .select()
          .from(availabilityEvents)
          .where(eq(availabilityEvents.id, eventId))
          .get()
        if (!row) return
        for (const socket of this.dashboardSockets) {
          this.sendDashboard(socket, { type: 'event', event: this.machines.eventDto(row) })
        }
      }),
      this.bus.on('latency.plan.changed', ({ sourceMachineId }) => {
        this.sendLatencyPlan(sourceMachineId)
      }),
      this.bus.on('latency.changed', ({ cell }) => {
        for (const socket of this.dashboardSockets) {
          this.sendDashboard(socket, { type: 'latency.updated', cell })
        }
      }),
      this.bus.on('speedtest.updated', ({ test }) => {
        for (const socket of this.dashboardSockets) {
          if (socket.data.subscriptions && !socket.data.subscriptions.has(test.machineId)) continue
          this.sendDashboard(socket, { type: 'speedtest.updated', test })
        }
      }),
      this.bus.on('provisioning.changed', ({ jobId }) => {
        if (!this.provisioning) return
        const job = this.provisioning.getJob(jobId)
        if (!job) return
        for (const socket of this.dashboardSockets) {
          this.sendDashboard(socket, { type: 'provisioning.updated', job })
        }
      }),
    )
  }

  private handleAgentMessage(socket: Bun.ServerWebSocket<SocketData>, raw: string | Buffer): void {
    const ws = socket as unknown as Bun.ServerWebSocket<AgentSocketData>
    if (raw.length > AGENT_MESSAGE_MAX_BYTES) {
      this.sendAgent(ws, {
        type: 'error',
        code: 'invalid_message',
        message: 'Message exceeds the maximum size',
        fatal: true,
      })
      ws.close(4009, 'message too large')
      return
    }
    const now = Date.now()
    if (!consumeRateLimit(ws.data, now, 400)) {
      this.sendAgent(ws, {
        type: 'error',
        code: 'rate_limited',
        message: 'Too many messages',
        fatal: false,
      })
      return
    }
    const frame = parseJsonFrame(raw)
    if (!frame.ok) {
      this.sendAgent(ws, {
        type: 'error',
        code: 'invalid_message',
        message: 'Message is not valid JSON',
        fatal: false,
      })
      return
    }
    const result = AgentMessageSchema.safeParse(frame.value)
    if (!result.success) {
      this.sendAgent(ws, {
        type: 'error',
        code: 'invalid_message',
        message: result.error.issues[0]?.message ?? 'Invalid message',
        fatal: false,
      })
      return
    }
    const message = result.data
    if (!ws.data.announced && message.type !== 'announce') {
      this.sendAgent(ws, {
        type: 'error',
        code: 'unauthorized',
        message: 'Announcement required before other messages',
        fatal: true,
      })
      ws.close(4002, 'announcement required')
      return
    }
    if (message.type === 'announce') {
      this.handleAnnouncement(ws, message)
      return
    }
    if (!ws.data.announced) return
    if (
      message.type === 'heartbeat' ||
      message.type === 'telemetry' ||
      message.type === 'telemetry_batch' ||
      message.type === 'processes' ||
      message.type === 'config_applied'
    ) {
      if (message.bootId !== ws.data.bootId || message.sessionId !== ws.data.sessionId) {
        this.sendAgent(ws, {
          type: 'error',
          code: 'machine_mismatch',
          message: 'Boot or session identifier does not match the announcement',
          fatal: true,
        })
        ws.close(4008, 'session mismatch')
        return
      }
    }
    if ('seq' in message) {
      if (message.seq <= ws.data.lastSeq) {
        this.sendAgent(ws, { type: 'ack', ackSeq: message.seq, serverTime: now })
        return
      }
      ws.data.lastSeq = message.seq
    }
    switch (message.type) {
      case 'heartbeat': {
        this.machines.markOnlineFromPresence(ws.data.machineId, now)
        this.agentSessions.touch(ws.data.sessionId, message.seq, now)
        this.sendAgent(ws, { type: 'ack', ackSeq: message.seq, serverTime: now })
        break
      }
      case 'telemetry': {
        const result = this.telemetry.ingest(
          {
            machineId: ws.data.machineId,
            bootId: message.bootId,
            sessionId: message.sessionId,
            receivedAt: now,
            currentSessionId: ws.data.sessionId,
          },
          message.seq,
          message.observedAt,
          message.snapshot,
        )
        if (result.accepted || result.duplicate) {
          this.sendAgent(ws, { type: 'ack', ackSeq: message.seq, serverTime: now })
        } else {
          this.sendAgent(ws, {
            type: 'error',
            code: 'invalid_message',
            message: `Telemetry rejected: ${result.reason ?? 'unknown reason'}`,
            fatal: false,
          })
        }
        break
      }
      case 'telemetry_batch': {
        const results = this.telemetry.ingestBatch(
          {
            machineId: ws.data.machineId,
            bootId: message.bootId,
            sessionId: message.sessionId,
            receivedAt: now,
            currentSessionId: ws.data.sessionId,
          },
          message,
        )
        const last = message.items.reduce((max, item) => Math.max(max, item.seq), 0)
        const accepted = results.filter((entry) => entry.accepted || entry.duplicate).length
        if (accepted === results.length) {
          this.sendAgent(ws, { type: 'ack', ackSeq: last, serverTime: now })
        } else {
          const rejected = results.find((entry) => !entry.accepted && !entry.duplicate)
          this.sendAgent(ws, {
            type: 'error',
            code: 'invalid_message',
            message: `Batch partially rejected at sequence ${rejected?.sequence ?? last}: ${rejected?.reason ?? 'unknown'}`,
            fatal: false,
          })
        }
        break
      }
      case 'command_result': {
        if (message.bootId !== ws.data.bootId || message.sessionId !== ws.data.sessionId) {
          this.sendAgent(ws, {
            type: 'error',
            code: 'machine_mismatch',
            message: 'Command result session does not match the authenticated agent',
            fatal: false,
          })
          break
        }
        this.commands.complete(
          ws.data.machineId,
          message.requestId,
          message.ok,
          message.result ?? null,
          message.error ?? null,
        )
        break
      }
      case 'latency_report': {
        if (message.bootId !== ws.data.bootId || message.sessionId !== ws.data.sessionId) {
          this.sendAgent(ws, {
            type: 'error',
            code: 'machine_mismatch',
            message: 'Latency report session does not match the authenticated agent',
            fatal: false,
          })
          break
        }
        this.latency.ingest(ws.data.machineId, message, ws.data.sessionId)
        break
      }
      case 'speedtest_progress': {
        if (message.bootId !== ws.data.bootId || message.sessionId !== ws.data.sessionId) {
          this.sendAgent(ws, {
            type: 'error',
            code: 'machine_mismatch',
            message: 'Speedtest progress session does not match the authenticated agent',
            fatal: false,
          })
          break
        }
        this.speedtests.ingest(ws.data.machineId, message)
        break
      }
      case 'config_applied': {
        this.agentConfiguration.delivery.handleAck(ws.data.machineId, message, now)
        break
      }
      case 'inventory': {
        this.telemetry.recordInventory(
          ws.data.machineId,
          message.observedAt,
          message.inventory,
          message.tailscale ?? null,
        )
        this.sendAgent(ws, { type: 'ack', ackSeq: message.seq, serverTime: now })
        break
      }
      case 'containers': {
        this.telemetry.recordContainers(ws.data.machineId, message.containers)
        this.sendAgent(ws, { type: 'ack', ackSeq: message.seq, serverTime: now })
        break
      }
      case 'services': {
        this.telemetry.recordServices(ws.data.machineId, message.services)
        this.sendAgent(ws, { type: 'ack', ackSeq: message.seq, serverTime: now })
        break
      }
      case 'processes': {
        const result = this.telemetry.recordProcesses(
          ws.data.machineId,
          message.observedAt,
          now,
          message.totalProcessCount,
          message.processes,
        )
        if (result.accepted) {
          this.sendAgent(ws, { type: 'ack', ackSeq: message.seq, serverTime: now })
        } else {
          this.sendAgent(ws, {
            type: 'error',
            code: 'invalid_message',
            message: `Process report rejected: ${result.reason ?? 'unknown reason'}`,
            fatal: false,
          })
        }
        break
      }
      case 'updates': {
        this.telemetry.recordUpdates(ws.data.machineId, message.updates)
        this.sendAgent(ws, { type: 'ack', ackSeq: message.seq, serverTime: now })
        break
      }
      case 'collector_status': {
        this.telemetry.recordCollectors(ws.data.machineId, message.collectors)
        this.sendAgent(ws, { type: 'ack', ackSeq: message.seq, serverTime: now })
        break
      }
      case 'shutdown': {
        ws.data.shutdown = true
        this.agentSessions.end(message.sessionId, message.reason, now)
        this.machines.recordEvent(ws.data.machineId, 'agent.shutdown', null, null, {
          reason: message.reason,
          at: message.at,
        })
        ws.close(1000, 'agent shutdown')
        break
      }
      default:
        break
    }
  }

  private handleAnnouncement(socket: Bun.ServerWebSocket<SocketData>, message: AgentMessage): void {
    const ws = socket as unknown as Bun.ServerWebSocket<AgentSocketData>
    if (message.type !== 'announce') return
    if (message.machineId !== ws.data.machineId) {
      this.sendAgent(ws, {
        type: 'error',
        code: 'machine_mismatch',
        message: 'Announced machine identity does not match the authenticated credential',
        fatal: true,
      })
      ws.close(4008, 'machine mismatch')
      return
    }
    if (message.protocolVersion !== PROTOCOL_VERSION) {
      this.sendAgent(ws, {
        type: 'error',
        code: 'protocol_mismatch',
        message: `Agent protocol ${message.protocolVersion} is not compatible with server protocol ${PROTOCOL_VERSION}`,
        fatal: true,
      })
      ws.close(4006, 'protocol mismatch')
      return
    }
    const now = Date.now()
    ws.data.announced = true
    ws.data.bootId = message.bootId
    ws.data.sessionId = message.sessionId
    ws.data.lastSeq = message.seq
    ws.data.lastPersistedAt = now
    const machine = this.machines.getRow(ws.data.machineId)
    if (!machine) {
      ws.close(4004, 'machine not found')
      return
    }
    const rejection = announcementRejection(machine)
    if (rejection) {
      this.sendAgent(ws, {
        type: 'error',
        code: rejection.code,
        message: rejection.message,
        fatal: true,
      })
      ws.close(rejection.closeCode, rejection.closeReason)
      return
    }
    this.machines.recordAnnouncement(
      machine.id,
      {
        bootId: message.bootId,
        sessionId: message.sessionId,
        hostname: message.hostname,
        agentVersion: message.agentVersion,
        protocolVersion: message.protocolVersion,
        capabilities: message.capabilities ?? [],
        os: message.os,
      },
      now,
    )
    try {
      this.agentUpdates?.handleAnnouncement({
        machineId: machine.id,
        agentVersion: message.agentVersion,
        report: message.agentUpdate ?? null,
        at: now,
      })
    } catch (error) {
      this.logger.warn('agent_update.reconcile_failed', {
        machineId: machine.id,
        error: error instanceof Error ? error.message : String(error),
      })
    }
    this.agentSessions.endReplaced(machine.id, machine.sessionId, now)
    this.agentSessions.announce(
      machine.id,
      {
        sessionId: message.sessionId,
        bootId: message.bootId,
        agentVersion: message.agentVersion,
        protocolVersion: message.protocolVersion,
        startedAt: message.startedAt,
        sequence: message.seq,
      },
      now,
    )
    const agentData = ws.data as unknown as AgentSocketData
    agentData.capabilities = message.capabilities ?? []
    this.machines.markOnlineFromPresence(machine.id, now)
    this.telemetry.recordCollectors(machine.id, message.collectors)
    recordAnnouncedInterfaces(
      this.db,
      this.bus,
      machine.id,
      message.interfaces,
      message.tailscale ?? null,
      now,
    )
    this.latency.reconcileDefaults()
    this.agentConfiguration.delivery.observeActiveState(
      machine.id,
      message.activeMonitoringConfig,
      now,
    )
    const snapshot = this.agentConfiguration.delivery.prepareHello(
      machine.id,
      message.capabilities ?? [],
      now,
    )
    const hello = serverHello({
      protocolVersion: PROTOCOL_VERSION,
      serverTime: now,
      machineId: machine.id,
      config: {},
      ...(snapshot ? { monitoringConfig: snapshot } : {}),
    })
    const helloAccepted = this.sendAgent(ws, hello)
    if (snapshot) {
      this.agentConfiguration.delivery.confirmHello(machine.id, snapshot, helloAccepted, now)
    }
    if (helloAccepted) {
      try {
        this.agentUpdates?.confirmAgentSession(machine.id, message.agentVersion, now)
      } catch (error) {
        this.logger.warn('agent_update.confirm_failed', {
          machineId: machine.id,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    this.sendLatencyPlan(machine.id)
    if (message.capabilities?.includes('commands')) this.commands.pendingFor(machine.id)
    this.logger.info('agent.connected', {
      machineId: machine.id,
      agentVersion: message.agentVersion,
      sessionId: message.sessionId,
      bootId: message.bootId,
    })
  }

  private sendLatencyPlan(machineId: string): void {
    const socket = this.agentSockets.get(machineId)
    if (!socket?.data.capabilities.includes('latency')) return
    const plan = this.latency.planFor(machineId)
    this.sendAgent(
      socket,
      serverLatencyPlan({
        revision: plan.revision,
        targets: plan.targets as LatencyPlanTarget[],
      }),
    )
  }

  private handleDashboardMessage(
    socket: Bun.ServerWebSocket<SocketData>,
    raw: string | Buffer,
  ): void {
    const ws = socket as unknown as Bun.ServerWebSocket<DashboardSocketData>
    this.revalidateDashboardSessions()
    if (!this.dashboardSockets.has(ws)) return
    if (raw.length > DASHBOARD_MESSAGE_MAX_BYTES) {
      ws.close(4009, 'message too large')
      return
    }
    const now = Date.now()
    if (!consumeRateLimit(ws.data, now, 100)) {
      this.sendDashboard(ws, { type: 'error', code: 'rate_limited', message: 'Too many messages' })
      return
    }
    const frame = parseJsonFrame(raw)
    if (!frame.ok) {
      this.sendDashboard(ws, { type: 'error', code: 'invalid_message', message: 'Invalid JSON' })
      return
    }
    const result = DashboardClientMessageSchema.safeParse(frame.value)
    if (!result.success) {
      this.sendDashboard(ws, { type: 'error', code: 'invalid_message', message: 'Invalid message' })
      return
    }
    const message = result.data
    if (message.type === 'subscribe') {
      ws.data.subscriptions = message.machineIds ? new Set(message.machineIds) : null
    } else if (message.type === 'resync') {
      this.sendSnapshot(ws)
    } else {
      this.sendDashboard(ws, { type: 'pong', serverTime: now })
    }
  }

  private sendSnapshot(socket: Bun.ServerWebSocket<SocketData>): void {
    const ws = socket as unknown as Bun.ServerWebSocket<DashboardSocketData>
    this.sendDashboard(ws, {
      type: 'snapshot',
      serverTime: Date.now(),
      machines: this.machines.listSummaries(),
      incidents: this.incidents.active(),
    })
  }

  private sendAgent(
    socket: Bun.ServerWebSocket<SocketData>,
    message: ServerToAgentMessage,
  ): boolean {
    const ws = socket as unknown as Bun.ServerWebSocket<AgentSocketData>
    return safeSend(ws, message, this.logger, MAX_QUEUED_BYTES, (value) =>
      encodeServerMessage(value as ServerToAgentMessage),
    )
  }

  private sendDashboard(socket: Bun.ServerWebSocket<SocketData>, message: unknown): void {
    const ws = socket as unknown as Bun.ServerWebSocket<DashboardSocketData>
    safeSend(ws, message, this.logger)
  }
}
