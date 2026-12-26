import type { AppSettingsDTO, SpeedtestSettingsDTO } from '@monitoring/protocol'
import {
  SPEEDTEST_DIRECTION_MODES,
  SPEEDTEST_IP_VERSIONS,
  SPEEDTEST_PORT_STRATEGIES,
  SPEEDTEST_PROVIDER_TYPES,
  SPEEDTEST_SERVER_SELECTION_STRATEGIES,
  SPEEDTEST_TRANSPORTS,
} from '@monitoring/protocol'
import type { Hono } from 'hono'
import { z } from 'zod'
import { requireAdmin, requireFreshSession } from '../../auth/middleware.ts'
import type { AppEnv } from '../../auth/types.ts'
import { ApiError } from '../../http/errors.ts'
import { actorOf } from '../../http/identity.ts'
import type { AppDependencies } from '../../http/types.ts'
import { parseBody } from '../../http/validation.ts'
import {
  type BackupSettingsPatch,
  getBackupSettings,
  saveBackupSettings,
} from '../../services/backup-settings.ts'
import { getSettings, saveSettingsSection } from '../../settings.ts'

const sectionSchemas: Record<keyof AppSettingsDTO, z.ZodType<unknown>> = {
  general: z
    .object({
      instanceName: z.string().min(1).max(60),
      publicUrl: z.string().url(),
      defaultTimezone: z.string().min(1).max(64),
      dashboardPublic: z.boolean(),
    })
    .partial(),
  monitoring: z
    .object({
      unreachableAfterSeconds: z.number().int().min(10).max(600),
      offlineAfterSeconds: z.number().int().min(30).max(3600),
      incidentGraceSeconds: z.number().int().min(0).max(3600),
      agentOutdatedAfterDays: z.number().int().min(1).max(3650),
      simulatorEnabled: z.boolean(),
    })
    .partial(),
  retention: z
    .object({
      rawHours: z.number().int().min(1).max(720),
      oneMinuteDays: z.number().int().min(1).max(3650),
      fifteenMinuteDays: z.number().int().min(1).max(3650),
      hourlyDays: z.number().int().min(1).max(3650),
      availabilityEventDays: z.number().int().min(1).max(3650),
      monitorCheckDays: z.number().int().min(1).max(3650),
    })
    .partial(),
  authentication: z
    .object({
      twoFactorRequiredForAdmins: z.boolean(),
      sessionExpiryDays: z.number().int().min(1).max(365),
    })
    .partial(),
  speedtest: z
    .object({
      provider: z.enum(SPEEDTEST_PROVIDER_TYPES),
      transport: z.enum(SPEEDTEST_TRANSPORTS),
      serverSelection: z.enum(SPEEDTEST_SERVER_SELECTION_STRATEGIES),
      preferredServerId: z.string().trim().max(64).nullable(),
      preferredRegion: z.string().trim().max(60),
      direction: z.enum(SPEEDTEST_DIRECTION_MODES),
      downloadDurationSeconds: z.number().int().min(1).max(60),
      uploadDurationSeconds: z.number().int().min(1).max(60),
      warmupSeconds: z.number().int().min(0).max(60),
      streams: z.number().int().min(1).max(256),
      reportingIntervalMs: z.number().int().min(100).max(5000),
      ipVersion: z.enum(SPEEDTEST_IP_VERSIONS),
      interfaceName: z.string().trim().max(64).nullable(),
      connectionTimeoutMs: z.number().int().min(500).max(30000),
      retry: z
        .object({
          onBusy: z.boolean(),
          onRefused: z.boolean(),
          onTimeout: z.boolean(),
          portStrategy: z.enum(SPEEDTEST_PORT_STRATEGIES),
          maxPortAttempts: z.number().int().min(1).max(50),
          minRetryDelayMs: z.number().int().min(0).max(10000),
          maxRetryDelayMs: z.number().int().min(0).max(10000),
        })
        .partial(),
      serverFallbackEnabled: z.boolean(),
      maxServersAttempted: z.number().int().min(1).max(20),
      selectionDeadlineMs: z.number().int().min(1000).max(180000),
      manualServerFallback: z.boolean(),
      maxDurationSeconds: z.number().int().min(1).max(60),
      maxStreams: z.number().int().min(1).max(256),
      maxAggregateBitrateMbps: z.number().int().min(1).max(1_000_000).nullable(),
      maxEstimatedTrafficBytes: z
        .number()
        .int()
        .min(1)
        .max(10 ** 15),
      dailyTrafficBudgetBytes: z
        .number()
        .int()
        .min(1)
        .max(10 ** 15)
        .nullable(),
      maxConcurrentTests: z.number().int().min(1).max(50),
      minCooldownSeconds: z.number().int().min(0).max(86400),
      highBandwidthThresholdBytes: z
        .number()
        .int()
        .min(0)
        .max(10 ** 15),
      maxExpandedPorts: z.number().int().min(1).max(1024),
      allowCustomTargets: z.boolean(),
      allowPrivateTargets: z.boolean(),
      trustedPrivateCidrs: z.array(z.string().trim().min(1).max(64)).max(100),
    })
    .partial(),
  backups: z
    .object({
      scheduleHours: z.number().int().min(1).max(8760),
      retentionDays: z.number().int().min(1).max(3650),
      localKeep: z.number().int().min(1).max(365),
      s3Enabled: z.boolean(),
      s3Endpoint: z.string().trim().max(2048).nullable(),
      s3Region: z.string().trim().max(128).nullable(),
      s3Bucket: z.string().trim().max(255).nullable(),
      s3AccessKeyId: z.string().trim().max(255).nullable(),
      s3SecretAccessKey: z.string().max(1024).nullable(),
      s3Prefix: z.string().trim().max(512),
      s3VirtualHostedStyle: z.boolean(),
    })
    .partial(),
}

export function registerSettingsRoutes(app: Hono<AppEnv>, deps: AppDependencies): void {
  const { services } = deps

  const effectiveSettings = () => ({
    ...getSettings(services.db),
    backups: getBackupSettings(services.db, services.config, services.logger),
  })

  app.get('/api/v1/settings', (c) => c.json(effectiveSettings()))

  app.patch('/api/v1/settings/:section', requireAdmin(), requireFreshSession(), async (c) => {
    const section = c.req.param('section') as keyof AppSettingsDTO
    if (!(section in sectionSchemas))
      throw new ApiError(404, 'not_found', 'Unknown settings section')
    const patch = parseBody(sectionSchemas[section], await c.req.json()) as Record<string, unknown>
    if (section === 'backups') {
      const saved = saveBackupSettings(
        services.db,
        services.config,
        patch as unknown as BackupSettingsPatch,
        actorOf(c),
        services.logger,
      )
      services.backups.reconfigure()
      services.audit.log(
        { type: 'user', id: actorOf(c), ip: c.get('clientIp') },
        'settings.updated',
        { type: 'settings', id: section },
        { fields: Object.keys(patch) },
      )
      return c.json(saved)
    }
    const current = getSettings(services.db)[section]
    const merged = { ...current, ...patch }
    if (section === 'general') {
      saveSettingsSection(services.db, 'general', merged as AppSettingsDTO['general'], actorOf(c))
    } else if (section === 'monitoring') {
      saveSettingsSection(
        services.db,
        'monitoring',
        merged as AppSettingsDTO['monitoring'],
        actorOf(c),
      )
    } else if (section === 'retention') {
      saveSettingsSection(
        services.db,
        'retention',
        merged as AppSettingsDTO['retention'],
        actorOf(c),
      )
    } else if (section === 'speedtest') {
      services.speedtestSettings.saveGlobal(patch as Partial<SpeedtestSettingsDTO>, actorOf(c))
    } else {
      saveSettingsSection(
        services.db,
        'authentication',
        merged as AppSettingsDTO['authentication'],
        actorOf(c),
      )
    }
    services.audit.log(
      { type: 'user', id: actorOf(c), ip: c.get('clientIp') },
      'settings.updated',
      { type: 'settings', id: section },
      { fields: Object.keys(patch) },
    )
    return c.json(getSettings(services.db)[section])
  })

  app.get('/api/v1/backups', (c) => c.json(services.backups.list()))

  app.post('/api/v1/backups', requireAdmin(), requireFreshSession(), async (c) => {
    const backup = await services.backups.create('manual')
    services.audit.log(
      { type: 'user', id: actorOf(c), ip: c.get('clientIp') },
      'backup.created',
      { type: 'backup', id: backup.id },
      { sizeBytes: backup.sizeBytes, status: backup.status },
    )
    return c.json(backup)
  })

  app.post('/api/v1/backups/:id/retry', requireAdmin(), requireFreshSession(), async (c) => {
    const backup = await services.backups.retry(c.req.param('id'))
    services.audit.log(
      { type: 'user', id: actorOf(c), ip: c.get('clientIp') },
      'backup.retried',
      { type: 'backup', id: backup.id },
      { sizeBytes: backup.sizeBytes, status: backup.status },
    )
    return c.json(backup)
  })

  app.post('/api/v1/backups/:id/sync', requireAdmin(), requireFreshSession(), async (c) => {
    const backup = await services.backups.syncOffsite(c.req.param('id'))
    services.audit.log(
      { type: 'user', id: actorOf(c), ip: c.get('clientIp') },
      'backup.synced',
      { type: 'backup', id: backup.id },
      { s3Key: backup.s3Key, status: backup.status },
    )
    return c.json(backup)
  })

  app.delete('/api/v1/backups/:id', requireAdmin(), requireFreshSession(), async (c) => {
    const id = c.req.param('id')
    const result = await services.backups.remove(id)
    services.audit.log(
      { type: 'user', id: actorOf(c), ip: c.get('clientIp') },
      'backup.deleted',
      { type: 'backup', id: result.id },
      { offsiteDeleted: result.offsiteDeleted },
    )
    return c.body(null, 204)
  })
}
