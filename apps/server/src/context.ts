import type { Database } from 'bun:sqlite'
import type { AppDatabase } from '@monitoring/database'
import type { AppConfig } from './config.ts'
import { EventBus } from './events.ts'
import type { Logger } from './logger.ts'
import { AgentCommandService } from './services/agent-commands.ts'
import { AgentConfigurationService } from './services/agent-configuration/service.ts'
import { AgentUpdatesService } from './services/agent-updates/service.ts'
import { AggregationService } from './services/aggregation.ts'
import { AlertEngine } from './services/alerts.ts'
import { AnalyticsService } from './services/analytics.ts'
import { AuditService } from './services/audit.ts'
import { AvailabilityService } from './services/availability.ts'
import { BackupService } from './services/backups.ts'
import { EnrollmentService } from './services/enrollment.ts'
import { IncidentService } from './services/incidents.ts'
import { LatencyService } from './services/latency.ts'
import { MachineDeletionService } from './services/machines/deletion.ts'
import { MachineService } from './services/machines.ts'
import { MonitorService } from './services/monitors.ts'
import { NotificationService } from './services/notifications.ts'
import { OperationsService } from './services/operations.ts'
import { ProvisioningService } from './services/provisioning.ts'
import { QuotaService } from './services/quotas.ts'
import { AgentReleaseService } from './services/releases.ts'
import { RetentionService } from './services/retention.ts'
import { RolloutService } from './services/rollouts.ts'
import { SoftwareUpdatesService } from './services/software-updates/service.ts'
import { SpeedtestService } from './services/speedtest.ts'
import { SpeedtestSettingsService } from './services/speedtest-settings.ts'
import { TelemetryService } from './services/telemetry.ts'

export interface ServiceContainer {
  config: AppConfig
  db: AppDatabase
  sqlite: Database
  logger: Logger
  bus: EventBus
  audit: AuditService
  machines: MachineService
  machineDeletion: MachineDeletionService
  agentConfiguration: AgentConfigurationService
  enrollment: EnrollmentService
  telemetry: TelemetryService
  availability: AvailabilityService
  aggregation: AggregationService
  retention: RetentionService
  quotas: QuotaService
  notifications: NotificationService
  incidents: IncidentService
  alerts: AlertEngine
  backups: BackupService
  monitors: MonitorService
  analytics: AnalyticsService
  releases: AgentReleaseService
  provisioning: ProvisioningService
  commands: AgentCommandService
  latency: LatencyService
  speedtests: SpeedtestService
  speedtestSettings: SpeedtestSettingsService
  operations: OperationsService
  rollouts: RolloutService
  softwareUpdates: SoftwareUpdatesService
  agentUpdates: AgentUpdatesService
}

export function createServices(input: {
  config: AppConfig
  db: AppDatabase
  sqlite: Database
  logger: Logger
  role?: 'server' | 'provisioner'
}): ServiceContainer {
  const { config, db, sqlite, logger } = input
  const bus = new EventBus(logger)
  const audit = new AuditService(db)
  const machines = new MachineService(db, bus, logger)
  const agentConfiguration = new AgentConfigurationService(
    db,
    sqlite,
    config,
    machines,
    bus,
    logger,
  )
  const enrollment = new EnrollmentService(db, config, bus, logger)
  const telemetry = new TelemetryService(db, machines, bus, logger)
  const commands = new AgentCommandService(db, bus, logger, config)
  const machineDeletion = new MachineDeletionService(config, machines, enrollment, commands)
  const notifications = new NotificationService(db, config, logger)
  const incidents = new IncidentService(db, notifications, bus, logger)
  const quotas = new QuotaService(db)
  const availability = new AvailabilityService(db, machines, logger)
  const aggregation = new AggregationService(db, config.rawRetentionHours, logger)
  const retention = new RetentionService(db, sqlite, config, aggregation, enrollment, audit, logger)
  const alerts = new AlertEngine(db, config, machines, incidents, quotas, logger)
  const backups = new BackupService(db, sqlite, config, incidents, logger)
  const monitors = new MonitorService(db, bus, logger, config)
  const analytics = new AnalyticsService(db, machines, incidents)
  const releases = new AgentReleaseService(
    db,
    config.artifactsDir,
    bus,
    logger,
    config.agentSigningPublicKey,
  )
  const provisioning = new ProvisioningService(db, config, enrollment, bus, logger)
  const latency = new LatencyService(db, sqlite, config, bus, logger)
  const speedtestSettings = new SpeedtestSettingsService(db, logger)
  const speedtests = new SpeedtestService(db, config, commands, bus, logger, speedtestSettings)
  const operations = new OperationsService(db, config, commands, audit, bus, logger)
  const rollouts = new RolloutService(db, config, provisioning, releases, audit, bus, logger)
  const softwareUpdates = new SoftwareUpdatesService(
    db,
    config,
    releases,
    audit,
    logger,
    provisioning,
    {
      createCacheDirectories: input.role !== 'provisioner',
    },
  )
  const agentUpdates = new AgentUpdatesService(
    db,
    config,
    commands,
    releases,
    softwareUpdates,
    audit,
    bus,
    logger,
  )
  commands.addCompletionListener((completion) => agentUpdates.onCommandCompletion(completion))

  return {
    config,
    db,
    sqlite,
    logger,
    bus,
    audit,
    machines,
    machineDeletion,
    agentConfiguration,
    enrollment,
    telemetry,
    availability,
    aggregation,
    retention,
    quotas,
    notifications,
    incidents,
    alerts,
    backups,
    monitors,
    analytics,
    releases,
    provisioning,
    commands,
    latency,
    speedtests,
    speedtestSettings,
    operations,
    rollouts,
    softwareUpdates,
    agentUpdates,
  }
}
