import type { AppDatabase } from '@monitoring/database'
import { appSettings } from '@monitoring/database'
import type { AppSettingsDTO } from '@monitoring/protocol'
import { DEFAULT_SPEEDTEST_SETTINGS } from '@monitoring/protocol'
import { PRODUCT } from '@monitoring/shared'
import { eq } from 'drizzle-orm'

/**
 * Static defaults shared by every installation.
 *
 * `publicUrl` is intentionally a loopback placeholder: a fresh installation
 * seeds its public URL from the validated `APP_URL` configuration through
 * `createDefaultSettings`. Persisted settings always take precedence, so this
 * value never overwrites an existing installation.
 */
export const DEFAULT_SETTINGS: AppSettingsDTO = {
  general: {
    instanceName: PRODUCT.name,
    publicUrl: 'http://127.0.0.1:3000',
    defaultTimezone: 'UTC',
    dashboardPublic: false,
  },
  monitoring: {
    unreachableAfterSeconds: 20,
    offlineAfterSeconds: 60,
    incidentGraceSeconds: 300,
    agentOutdatedAfterDays: 30,
    simulatorEnabled: false,
  },
  retention: {
    rawHours: 24,
    oneMinuteDays: 30,
    fifteenMinuteDays: 90,
    hourlyDays: 365,
    availabilityEventDays: 365,
    monitorCheckDays: 90,
  },
  authentication: {
    twoFactorRequiredForAdmins: false,
    sessionExpiryDays: 7,
  },
  speedtest: DEFAULT_SPEEDTEST_SETTINGS,
  backups: {
    scheduleHours: 24,
    retentionDays: 14,
    localKeep: 3,
    s3Enabled: false,
    s3Endpoint: null,
    s3Region: null,
    s3Bucket: null,
    s3AccessKeyId: null,
    s3SecretAccessKeyConfigured: false,
    s3Prefix: '',
    s3VirtualHostedStyle: false,
    source: 'environment',
  },
}

type Section = keyof AppSettingsDTO

export interface DefaultSettingsOptions {
  /** Public dashboard URL advertised to agents and used in generated commands. */
  publicUrl: string
  instanceName?: string
  /** Environment-derived backup defaults; persisted database settings still win. */
  backups?: AppSettingsDTO['backups']
}

/**
 * Builds the initial settings for a fresh installation from validated
 * configuration. Persisted user preferences are never replaced by this value.
 */
export function createDefaultSettings(options: DefaultSettingsOptions): AppSettingsDTO {
  return {
    ...DEFAULT_SETTINGS,
    general: {
      ...DEFAULT_SETTINGS.general,
      instanceName: options.instanceName ?? DEFAULT_SETTINGS.general.instanceName,
      publicUrl: options.publicUrl,
    },
    backups: options.backups ?? DEFAULT_SETTINGS.backups,
  }
}

function rowValue<T>(db: AppDatabase, key: string, fallback: T): T {
  const row = db.select().from(appSettings).where(eq(appSettings.key, key)).get()
  if (!row) return fallback
  return row.value as T
}

export function getSettings(
  db: AppDatabase,
  defaults: AppSettingsDTO = DEFAULT_SETTINGS,
): AppSettingsDTO {
  const storedSpeedtest = rowValue<Partial<AppSettingsDTO['speedtest']>>(db, 'speedtest', {})
  return {
    general: { ...defaults.general, ...rowValue(db, 'general', {}) },
    monitoring: { ...defaults.monitoring, ...rowValue(db, 'monitoring', {}) },
    retention: { ...defaults.retention, ...rowValue(db, 'retention', {}) },
    authentication: { ...defaults.authentication, ...rowValue(db, 'authentication', {}) },
    speedtest: {
      ...defaults.speedtest,
      ...storedSpeedtest,
      retry: {
        ...defaults.speedtest.retry,
        ...(storedSpeedtest.retry ?? {}),
      },
    },
    backups: settingsBackups(db, defaults.backups),
  }
}

/**
 * Stored backup settings win over environment defaults. The stored row omits
 * the write-only secret indicator, so it is derived from the encrypted secret
 * row's presence.
 */
function settingsBackups(
  db: AppDatabase,
  defaults: AppSettingsDTO['backups'],
): AppSettingsDTO['backups'] {
  const row = db.select().from(appSettings).where(eq(appSettings.key, 'backups')).get()
  if (!row || typeof row.value !== 'object' || row.value === null) return defaults
  const secretRow = db
    .select()
    .from(appSettings)
    .where(eq(appSettings.key, 'backups.s3-secret'))
    .get()
  return {
    ...defaults,
    ...(row.value as Partial<AppSettingsDTO['backups']>),
    s3SecretAccessKeyConfigured: Boolean(secretRow),
    source: 'database',
  }
}

export function getSettingsSection<S extends Section>(
  db: AppDatabase,
  section: S,
): AppSettingsDTO[S] {
  return getSettings(db)[section]
}

export function saveSettingsSection<S extends Section>(
  db: AppDatabase,
  section: S,
  value: AppSettingsDTO[S],
  updatedBy: string | null,
): AppSettingsDTO[S] {
  const merged = { ...DEFAULT_SETTINGS[section], ...value }
  db.insert(appSettings)
    .values({ key: section, value: merged, updatedAt: Date.now(), updatedBy })
    .onConflictDoUpdate({
      target: appSettings.key,
      set: { value: merged, updatedAt: Date.now(), updatedBy },
    })
    .run()
  return merged as AppSettingsDTO[S]
}

export function saveSettings(
  db: AppDatabase,
  settings: AppSettingsDTO,
  updatedBy: string | null,
): void {
  for (const section of Object.keys(settings) as Section[]) {
    saveSettingsSection(db, section, settings[section], updatedBy)
  }
}

export function seedSettings(db: AppDatabase, defaults: AppSettingsDTO = DEFAULT_SETTINGS): void {
  for (const section of Object.keys(defaults) as Section[]) {
    // Backup settings stay environment-derived until a user saves them through
    // the settings API; seeding them would freeze environment defaults in the DB.
    if (section === 'backups') continue
    const exists = db.select().from(appSettings).where(eq(appSettings.key, section)).get()
    if (!exists) {
      db.insert(appSettings).values({ key: section, value: defaults[section] }).run()
    }
  }
}
