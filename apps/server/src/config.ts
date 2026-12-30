import fs from 'node:fs'
import path from 'node:path'
import {
  ConfigError,
  envBool,
  envInt,
  optionalEnv,
  parseCommaList,
} from '@monitoring/shared/env.ts'
import { loadOfficialDistributionConfig } from './build-info.ts'
import { nativeDataRoot } from './installation.ts'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'
export type OperatingMode = 'monitoring' | 'managed' | 'provisioning'
export type ConfigRole = 'server' | 'provisioner'
export const OPERATING_MODES: readonly OperatingMode[] = ['monitoring', 'managed', 'provisioning']

export interface OidcConfig {
  enabled: boolean
  providerId: string
  displayName: string
  discoveryUrl?: string
  clientId?: string
  clientSecret?: string
  scopes: string[]
  allowSignup: boolean
  adminGroups: string[]
  groupsClaim: string
}

export interface McpConfig {
  enabled: boolean
  apiToken?: string
  tokenRole: 'admin' | 'viewer'
}

export interface AppConfig {
  env: 'development' | 'test' | 'production'
  isProduction: boolean
  appUrl: string
  appPort: number
  updateNotificationDestinations?: string[]
  updateNotificationEvents?: string[]
  appHost: string
  agentPort: number
  agentHost: string
  agentPublicUrl: string
  databasePath: string
  dataDir: string
  backupsDir: string
  artifactsDir: string
  staticDir: string
  authSecret: string
  machineTokenPepper: string
  encryptionKey: string
  oidc: OidcConfig
  mcp: McpConfig
  trustedOrigins: string[]
  dashboardPublic: boolean
  trustedProxies: string[]
  /** Installation operating policy. `monitoring` is read-only regarding machines. */
  operatingMode: OperatingMode
  /** True when remote management (agent commands, SSH actions, WOL) is enabled. */
  managementEnabled: boolean
  /** Derived compatibility flag: true only when the SSH provisioning worker is enabled. */
  provisioningEnabled: boolean
  provisioningAllowedHosts: string[]
  provisioningTailscaleDiscovery: boolean
  provisioningTailscaleBin: string
  provisioningKeyDir: string
  provisioningKeyInboxDir: string
  provisioningArtifactsDir: string
  provisioningKnownHostsDir: string
  simulatorEnabled: boolean
  demoMode: boolean
  logLevel: LogLevel
  rawRetentionHours: number
  oneMinuteRetentionDays: number
  fifteenMinuteRetentionDays: number
  hourlyRetentionDays: number
  availabilityRetentionDays: number
  monitorCheckRetentionDays: number
  latencyEnabled: boolean
  latencyIntervalSeconds: number
  latencyRawRetentionHours: number
  latencyFiveMinuteRetentionDays: number
  latencyHourlyRetentionDays: number
  latencyDailyRetentionDays: number
  speedtestEnabled: boolean
  speedtestBaseUrl: string
  speedtestDownloadDurationMs: number
  speedtestUploadDurationMs: number
  speedtestMaxDownloadBytes: number
  speedtestMaxUploadBytes: number
  speedtestLatencyProbes: number
  speedtestDefaultDurationSeconds: number
  speedtestTimeoutMs: number
  speedtestRetentionDays: number
  backupRetentionDays: number
  backupScheduleHours: number
  /** How many of the most recent backups stay as local files; older verified
   * backups with an offsite copy have their local file removed (row kept). */
  backupLocalKeep: number
  /** Optional S3-compatible offsite copy of verified backups. */
  backupS3Enabled: boolean
  backupS3Endpoint?: string
  backupS3Region?: string
  backupS3Bucket?: string
  backupS3AccessKeyId?: string
  backupS3SecretAccessKey?: string
  backupS3Prefix: string
  backupS3VirtualHostedStyle: boolean
  adminEmail?: string
  adminPassword?: string
  agentSigningPublicKey?: string
  agentLatestVersion: string
  artifactCacheDir: string
  releaseCatalogPublicKey?: string
  updateSourceUrl?: string
  updateSourceName?: string
  updateOffline: boolean
  updateAllowInsecureHttp: boolean
  officialUpdateSourceUrl?: string
  officialDistribution?: {
    identity: string
    catalogUrl: string
    keyIds: string[]
  }
  deploymentAdminUrl?: string
  metrics: boolean
}

function repoRoot(): string {
  return path.resolve(import.meta.dir, '..', '..', '..')
}

function clampInt(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(Math.trunc(value), maximum))
}

function toHttpBase(value: string): string {
  return value
    .trim()
    .replace(/\/+$/, '')
    .replace(/^ws(s?):\/\//, 'http$1://')
}

function parseUrl(value: string, name: string, protocols: string[]): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new ConfigError(`${name} must be an absolute URL, got "${value}"`)
  }
  if (!protocols.includes(url.protocol)) {
    throw new ConfigError(`${name} must use ${protocols.join(' or ')}, got "${url.protocol}"`)
  }
  if (!url.hostname) throw new ConfigError(`${name} must include a hostname`)
  return url
}

function assertPort(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 1 || value > 65_535) {
    throw new ConfigError(`${name} must be an integer between 1 and 65535, got ${value}`)
  }
}

function assertExistingPathType(value: string, name: string, kind: 'file' | 'directory'): void {
  if (!fs.existsSync(value)) return
  const stats = fs.statSync(value)
  if (kind === 'file' ? !stats.isFile() : !stats.isDirectory()) {
    throw new ConfigError(
      `${name} points to a ${stats.isDirectory() ? 'directory' : 'file'}: ${value}`,
    )
  }
}

function assertWritableDirectory(value: string, name: string): void {
  if (!fs.existsSync(value)) return
  try {
    fs.accessSync(value, fs.constants.W_OK)
  } catch {
    throw new ConfigError(`${name} is not writable by the application user: ${value}`)
  }
}

function normalizeS3Prefix(value: string | undefined): string {
  const trimmed = (value ?? '').trim().replace(/^\/+/, '')
  if (!trimmed) return ''
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`
}

function assertReadableDirectory(value: string, name: string): void {
  if (!fs.existsSync(value)) return
  try {
    fs.accessSync(value, fs.constants.R_OK | fs.constants.X_OK)
  } catch {
    throw new ConfigError(`${name} is not readable by the application user: ${value}`)
  }
}

function validateConfig(config: AppConfig, role: ConfigRole = 'server'): AppConfig {
  if (!['development', 'test', 'production'].includes(config.env)) {
    throw new ConfigError(`NODE_ENV must be development, test or production, got "${config.env}"`)
  }
  if (!OPERATING_MODES.includes(config.operatingMode)) {
    throw new ConfigError(
      `OPERATING_MODE must be one of ${OPERATING_MODES.join(', ')}, got "${config.operatingMode}"`,
    )
  }
  if (config.managementEnabled !== (config.operatingMode !== 'monitoring')) {
    throw new ConfigError('managementEnabled is derived from OPERATING_MODE')
  }
  if (config.provisioningEnabled !== (config.operatingMode === 'provisioning')) {
    throw new ConfigError('provisioningEnabled is derived from OPERATING_MODE')
  }
  parseUrl(config.appUrl, 'APP_URL', ['http:', 'https:'])
  parseUrl(config.agentPublicUrl, 'AGENT_PUBLIC_URL', ['http:', 'https:', 'ws:', 'wss:'])
  parseUrl(config.speedtestBaseUrl, 'SPEEDTEST_BASE_URL', ['http:', 'https:'])
  assertPort(config.appPort, 'APP_PORT')
  assertPort(config.agentPort, 'AGENT_PORT')
  if (config.appPort === config.agentPort) {
    throw new ConfigError('APP_PORT and AGENT_PORT must differ')
  }
  if (!config.appHost.trim()) throw new ConfigError('APP_BIND_HOST must not be empty')
  if (!config.agentHost.trim()) throw new ConfigError('AGENT_BIND_HOST must not be empty')
  if (!['debug', 'info', 'warn', 'error'].includes(config.logLevel)) {
    throw new ConfigError(`LOG_LEVEL must be debug, info, warn or error, got "${config.logLevel}"`)
  }
  if (config.adminPassword !== undefined && config.adminPassword.length < 12) {
    throw new ConfigError('ADMIN_PASSWORD must be at least 12 characters')
  }
  if (config.env === 'production' && config.demoMode) {
    throw new ConfigError('DEMO_MODE is for development only and cannot be enabled in production')
  }
  assertExistingPathType(config.databasePath, 'DATABASE_PATH', 'file')
  assertExistingPathType(config.dataDir, 'DATA_DIR', 'directory')
  assertExistingPathType(config.staticDir, 'STATIC_DIR', 'directory')
  assertExistingPathType(config.artifactsDir, 'AGENT_ARTIFACTS_DIR', 'directory')
  assertExistingPathType(config.artifactCacheDir, 'ARTIFACT_CACHE_DIR', 'directory')
  assertWritableDirectory(config.dataDir, 'DATA_DIR')
  assertReadableDirectory(config.artifactsDir, 'AGENT_ARTIFACTS_DIR')
  if (role === 'server') {
    assertWritableDirectory(config.artifactCacheDir, 'ARTIFACT_CACHE_DIR')
  } else {
    assertReadableDirectory(config.artifactCacheDir, 'ARTIFACT_CACHE_DIR')
  }
  assertWritableDirectory(path.dirname(config.databasePath), 'DATABASE_PATH parent')
  if (config.updateSourceUrl) {
    parseUrl(config.updateSourceUrl, 'UPDATE_SOURCE_URL', ['http:', 'https:'])
    if (
      config.updateSourceUrl.startsWith('http://') &&
      config.isProduction &&
      !config.updateAllowInsecureHttp
    ) {
      throw new ConfigError('UPDATE_SOURCE_URL must use https in production')
    }
  }
  if (config.officialUpdateSourceUrl) {
    parseUrl(config.officialUpdateSourceUrl, 'OFFICIAL_RELEASE_SOURCE_URL', ['https:'])
  }
  if (config.deploymentAdminUrl) {
    parseUrl(config.deploymentAdminUrl, 'DEPLOYMENT_ADMIN_URL', ['http:', 'https:'])
  }
  if (config.oidc.enabled) {
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(config.oidc.providerId)) {
      throw new ConfigError(
        'OIDC_PROVIDER_ID must contain lowercase letters, digits, underscores or hyphens',
      )
    }
    if (!config.oidc.displayName.trim()) {
      throw new ConfigError('OIDC_DISPLAY_NAME must not be empty')
    }
    if (!config.oidc.discoveryUrl) {
      throw new ConfigError('OIDC_DISCOVERY_URL is required when OIDC_ENABLED=true')
    }
    const discoveryUrl = parseUrl(config.oidc.discoveryUrl, 'OIDC_DISCOVERY_URL', [
      'http:',
      'https:',
    ])
    if (discoveryUrl.protocol === 'http:' && config.isProduction) {
      throw new ConfigError('OIDC_DISCOVERY_URL must use https in production')
    }
    if (!config.oidc.clientId?.trim()) {
      throw new ConfigError('OIDC_CLIENT_ID is required when OIDC_ENABLED=true')
    }
    if (!config.oidc.clientSecret?.trim()) {
      throw new ConfigError('OIDC_CLIENT_SECRET is required when OIDC_ENABLED=true')
    }
    if (config.oidc.scopes.length === 0) {
      throw new ConfigError('OIDC_SCOPES must include at least one scope when OIDC_ENABLED=true')
    }
    if (!config.oidc.groupsClaim.trim()) {
      throw new ConfigError('OIDC_GROUPS_CLAIM must not be empty')
    }
  }
  if (config.mcp.apiToken !== undefined && config.mcp.apiToken.length < 16) {
    throw new ConfigError('MCP_API_TOKEN must be at least 16 characters when set')
  }
  if (!['admin', 'viewer'].includes(config.mcp.tokenRole)) {
    throw new ConfigError('MCP_TOKEN_ROLE must be admin or viewer')
  }
  if (role === 'server') {
    assertExistingPathType(config.backupsDir, 'BACKUP_DIR', 'directory')
    assertWritableDirectory(config.backupsDir, 'BACKUP_DIR')
    if (config.backupS3Enabled) {
      if (!config.backupS3Bucket) {
        throw new ConfigError('BACKUP_S3_BUCKET is required when BACKUP_S3_ENABLED=true')
      }
      if (!config.backupS3AccessKeyId || !config.backupS3SecretAccessKey) {
        throw new ConfigError(
          'BACKUP_S3_ACCESS_KEY_ID and BACKUP_S3_SECRET_ACCESS_KEY are required when BACKUP_S3_ENABLED=true',
        )
      }
      if (config.backupS3Endpoint) {
        parseUrl(config.backupS3Endpoint, 'BACKUP_S3_ENDPOINT', ['http:', 'https:'])
      }
    }
  }
  return config
}

export function createConfig(
  overrides: Partial<AppConfig> = {},
  options: { role?: ConfigRole } = {},
): AppConfig {
  const env = (Bun.env.NODE_ENV as AppConfig['env']) ?? 'development'
  const isProduction = env === 'production'
  const appUrl = optionalEnv('APP_URL') ?? 'http://localhost:3000'
  const authSecret = optionalEnv('BETTER_AUTH_SECRET') ?? 'dev-only-insecure-secret-change-me-000'

  if (isProduction && (!optionalEnv('BETTER_AUTH_SECRET') || authSecret.length < 32)) {
    throw new ConfigError('BETTER_AUTH_SECRET must be set to at least 32 characters in production')
  }
  if (isProduction && !appUrl.startsWith('https://') && !envBool('ALLOW_INSECURE_HTTP')) {
    throw new ConfigError('APP_URL must use https in production (or set ALLOW_INSECURE_HTTP=true)')
  }

  const appPort = envInt('APP_PORT', 3000)
  const agentPort = envInt('AGENT_PORT', 3001)
  if (appPort === agentPort) throw new ConfigError('APP_PORT and AGENT_PORT must differ')

  const dataDir = path.resolve(
    optionalEnv('DATA_DIR') ??
      (optionalEnv('RACKONTE_LAYOUT') === 'native' && !optionalEnv('DATABASE_PATH')
        ? nativeDataRoot()
        : path.join(repoRoot(), 'data')),
  )
  const databasePath = path.resolve(
    optionalEnv('DATABASE_PATH') ?? path.join(dataDir, 'monitoring.sqlite'),
  )
  const defaultAgentUrl = isProduction
    ? `${appUrl.replace(/^http/, 'ws').replace(/:\d+$/, '')}:${agentPort}`
    : `ws://127.0.0.1:${agentPort}`

  const embeddedOfficial = loadOfficialDistributionConfig()
  const trustedOrigins = [
    appUrl,
    ...(isProduction ? [] : ['http://localhost:5173', 'http://127.0.0.1:5173']),
    ...parseCommaList(optionalEnv('TRUSTED_ORIGINS')),
  ]

  const rawOperatingMode = optionalEnv('OPERATING_MODE')
  const legacyProvisioning = envBool('PROVISIONING_ENABLED', false)
  if (rawOperatingMode && !OPERATING_MODES.includes(rawOperatingMode as OperatingMode)) {
    throw new ConfigError(
      `OPERATING_MODE must be one of ${OPERATING_MODES.join(', ')}, got "${rawOperatingMode}"`,
    )
  }
  const explicitMode = rawOperatingMode as OperatingMode | undefined
  if (explicitMode && explicitMode !== 'provisioning' && legacyProvisioning) {
    throw new ConfigError(
      `OPERATING_MODE=${explicitMode} conflicts with PROVISIONING_ENABLED=true; use OPERATING_MODE=provisioning`,
    )
  }
  const operatingMode: OperatingMode =
    explicitMode ?? (legacyProvisioning ? 'provisioning' : 'monitoring')

  const config: AppConfig = {
    env,
    isProduction,
    appUrl,
    appPort,
    updateNotificationDestinations: parseCommaList(optionalEnv('RACKONTE_UPDATE_DESTINATIONS')),
    updateNotificationEvents: parseCommaList(optionalEnv('RACKONTE_UPDATE_EVENTS')),
    appHost: optionalEnv('APP_BIND_HOST') ?? '127.0.0.1',
    agentPort,
    agentHost: optionalEnv('AGENT_BIND_HOST') ?? '127.0.0.1',
    agentPublicUrl: optionalEnv('AGENT_PUBLIC_URL') ?? defaultAgentUrl,
    databasePath,
    dataDir,
    backupsDir: path.resolve(optionalEnv('BACKUP_DIR') ?? path.join(dataDir, 'backups')),
    artifactsDir: path.resolve(
      optionalEnv('AGENT_ARTIFACTS_DIR') ?? path.join(repoRoot(), 'artifacts', 'agent'),
    ),
    staticDir: path.resolve(
      optionalEnv('STATIC_DIR') ?? path.join(repoRoot(), 'apps', 'web', 'dist'),
    ),
    authSecret,
    machineTokenPepper: optionalEnv('MACHINE_TOKEN_PEPPER') ?? authSecret,
    encryptionKey: optionalEnv('ENCRYPTION_KEY') ?? authSecret,
    oidc: {
      enabled: envBool('OIDC_ENABLED', false),
      providerId: optionalEnv('OIDC_PROVIDER_ID')?.trim() || 'oidc',
      displayName: optionalEnv('OIDC_DISPLAY_NAME')?.trim() || 'Single sign-on',
      discoveryUrl: optionalEnv('OIDC_DISCOVERY_URL')?.trim() || undefined,
      clientId: optionalEnv('OIDC_CLIENT_ID')?.trim() || undefined,
      clientSecret: optionalEnv('OIDC_CLIENT_SECRET')?.trim() || undefined,
      scopes: parseCommaList(optionalEnv('OIDC_SCOPES') ?? 'openid,profile,email'),
      allowSignup: envBool('OIDC_ALLOW_SIGNUP', false),
      adminGroups: parseCommaList(optionalEnv('OIDC_ADMIN_GROUPS')),
      groupsClaim: optionalEnv('OIDC_GROUPS_CLAIM')?.trim() || 'groups',
    },
    mcp: {
      enabled: envBool('MCP_ENABLED', false),
      apiToken: optionalEnv('MCP_API_TOKEN')?.trim() || undefined,
      tokenRole: (optionalEnv('MCP_TOKEN_ROLE')?.trim() || 'admin') as McpConfig['tokenRole'],
    },
    trustedOrigins: [...new Set(trustedOrigins)],
    dashboardPublic: envBool('DASHBOARD_PUBLIC', false),
    trustedProxies: parseCommaList(optionalEnv('TRUSTED_PROXIES') ?? '127.0.0.1,::1'),
    operatingMode,
    managementEnabled: operatingMode !== 'monitoring',
    provisioningEnabled: operatingMode === 'provisioning',
    provisioningAllowedHosts: parseCommaList(optionalEnv('PROVISIONING_ALLOWED_HOSTS')),
    provisioningTailscaleDiscovery: envBool('PROVISIONING_TAILSCALE_DISCOVERY', false),
    provisioningTailscaleBin: optionalEnv('PROVISIONING_TAILSCALE_BIN')?.trim() || 'tailscale',
    provisioningKeyDir: path.resolve(
      optionalEnv('PROVISIONING_KEY_DIR') ?? '/etc/monitoring/ssh-keys',
    ),
    provisioningKeyInboxDir: path.resolve(
      optionalEnv('PROVISIONING_KEY_INBOX_DIR') ?? path.join(dataDir, 'key-inbox'),
    ),
    provisioningArtifactsDir: path.resolve(
      optionalEnv('PROVISIONING_ARTIFACTS_DIR') ?? path.join(repoRoot(), 'artifacts', 'agent'),
    ),
    provisioningKnownHostsDir: path.resolve(
      optionalEnv('PROVISIONING_KNOWN_HOSTS_DIR') ?? path.join(dataDir, 'known-hosts'),
    ),
    simulatorEnabled: envBool('SIMULATOR_ENABLED', false),
    demoMode: envBool('DEMO_MODE', false),
    logLevel: (optionalEnv('LOG_LEVEL') as LogLevel) ?? 'info',
    rawRetentionHours: envInt('RAW_RETENTION_HOURS', 24),
    oneMinuteRetentionDays: envInt('ROLLUP_1M_RETENTION_DAYS', 30),
    fifteenMinuteRetentionDays: envInt('ROLLUP_15M_RETENTION_DAYS', 90),
    hourlyRetentionDays: envInt('ROLLUP_1H_RETENTION_DAYS', 365),
    availabilityRetentionDays: envInt('AVAILABILITY_RETENTION_DAYS', 365),
    monitorCheckRetentionDays: envInt('MONITOR_CHECK_RETENTION_DAYS', 90),
    latencyEnabled: envBool('LATENCY_ENABLED', true),
    latencyIntervalSeconds: Math.max(30, Math.min(envInt('LATENCY_INTERVAL_SECONDS', 60), 3600)),
    latencyRawRetentionHours: Math.max(1, envInt('LATENCY_RAW_RETENTION_HOURS', 24)),
    latencyFiveMinuteRetentionDays: Math.max(1, envInt('LATENCY_5M_RETENTION_DAYS', 30)),
    latencyHourlyRetentionDays: Math.max(1, envInt('LATENCY_HOURLY_RETENTION_DAYS', 90)),
    latencyDailyRetentionDays: Math.max(1, envInt('LATENCY_DAILY_RETENTION_DAYS', 365)),
    speedtestEnabled: envBool('SPEEDTEST_ENABLED', true),
    speedtestBaseUrl: toHttpBase(
      optionalEnv('SPEEDTEST_BASE_URL') ?? optionalEnv('AGENT_PUBLIC_URL') ?? defaultAgentUrl,
    ),
    speedtestDownloadDurationMs: clampInt(
      envInt('SPEEDTEST_DOWNLOAD_DURATION_MS', 6_000),
      2_000,
      12_000,
    ),
    speedtestUploadDurationMs: clampInt(
      envInt('SPEEDTEST_UPLOAD_DURATION_MS', 5_000),
      2_000,
      12_000,
    ),
    speedtestMaxDownloadBytes: clampInt(
      envInt('SPEEDTEST_MAX_DOWNLOAD_BYTES', 64 * 1024 * 1024),
      1024 * 1024,
      256 * 1024 * 1024,
    ),
    speedtestMaxUploadBytes: clampInt(
      envInt('SPEEDTEST_MAX_UPLOAD_BYTES', 8 * 1024 * 1024),
      1024 * 1024,
      64 * 1024 * 1024,
    ),
    speedtestLatencyProbes: clampInt(envInt('SPEEDTEST_LATENCY_PROBES', 6), 3, 10),
    speedtestDefaultDurationSeconds: clampInt(envInt('SPEEDTEST_DURATION_SECONDS', 10), 3, 30),
    speedtestTimeoutMs: clampInt(envInt('SPEEDTEST_TIMEOUT_MS', 30_000), 10_000, 60_000),
    speedtestRetentionDays: clampInt(envInt('SPEEDTEST_RETENTION_DAYS', 365), 1, 3650),
    backupRetentionDays: envInt('BACKUP_RETENTION_DAYS', 14),
    backupScheduleHours: envInt('BACKUP_SCHEDULE_HOURS', 24),
    backupLocalKeep: clampInt(envInt('BACKUP_LOCAL_KEEP', 3), 1, 365),
    backupS3Enabled: envBool('BACKUP_S3_ENABLED', false),
    backupS3Endpoint: optionalEnv('BACKUP_S3_ENDPOINT')?.trim() || undefined,
    backupS3Region: optionalEnv('BACKUP_S3_REGION')?.trim() || undefined,
    backupS3Bucket: optionalEnv('BACKUP_S3_BUCKET')?.trim() || undefined,
    backupS3AccessKeyId: optionalEnv('BACKUP_S3_ACCESS_KEY_ID')?.trim() || undefined,
    backupS3SecretAccessKey: optionalEnv('BACKUP_S3_SECRET_ACCESS_KEY')?.trim() || undefined,
    backupS3Prefix: normalizeS3Prefix(optionalEnv('BACKUP_S3_PREFIX')),
    backupS3VirtualHostedStyle: envBool('BACKUP_S3_VIRTUAL_HOSTED_STYLE', false),
    adminEmail: optionalEnv('ADMIN_EMAIL'),
    adminPassword: optionalEnv('ADMIN_PASSWORD'),
    agentSigningPublicKey: optionalEnv('AGENT_SIGNING_PUBLIC_KEY'),
    agentLatestVersion: optionalEnv('AGENT_LATEST_VERSION') ?? '0.9.0',
    artifactCacheDir: path.resolve(
      optionalEnv('ARTIFACT_CACHE_DIR') ?? path.join(dataDir, 'artifact-cache'),
    ),
    releaseCatalogPublicKey:
      optionalEnv('RELEASE_CATALOG_PUBLIC_KEY') ??
      optionalEnv('AGENT_SIGNING_PUBLIC_KEY') ??
      (embeddedOfficial && embeddedOfficial.keys.length > 0
        ? embeddedOfficial.keys.map((key) => key.publicKey).join('\n')
        : undefined),
    updateSourceUrl: optionalEnv('UPDATE_SOURCE_URL'),
    updateSourceName: optionalEnv('UPDATE_SOURCE_NAME'),
    updateOffline: envBool('UPDATE_OFFLINE', false),
    updateAllowInsecureHttp: envBool('UPDATE_ALLOW_INSECURE_HTTP', false),
    officialUpdateSourceUrl:
      optionalEnv('OFFICIAL_RELEASE_SOURCE_URL') ?? embeddedOfficial?.catalogUrl,
    officialDistribution: embeddedOfficial
      ? {
          identity: embeddedOfficial.identity,
          catalogUrl: embeddedOfficial.catalogUrl,
          keyIds: embeddedOfficial.keys.map((key) => key.keyId),
        }
      : undefined,
    deploymentAdminUrl: optionalEnv('DEPLOYMENT_ADMIN_URL'),
    metrics: envBool('METRICS_ENABLED', false),
  }

  if (config.simulatorEnabled && isProduction) {
    // Allowed, but clearly flagged in the UI and logs. It must never be implicit.
    console.warn('[config] SIMULATOR_ENABLED=true: simulated machines will be marked in the UI')
  }

  const merged = { ...config, ...overrides }
  // Programmatic callers (tests and embedding) may still request the legacy
  // boolean instead of the operating mode. Normalize both inputs here so the
  // derived flags can never disagree with the policy.
  if (overrides.operatingMode !== undefined) {
    merged.operatingMode = overrides.operatingMode
  } else if (
    overrides.provisioningEnabled !== undefined &&
    overrides.provisioningEnabled !== config.provisioningEnabled
  ) {
    merged.operatingMode = overrides.provisioningEnabled ? 'provisioning' : 'monitoring'
  }
  merged.managementEnabled = merged.operatingMode !== 'monitoring'
  merged.provisioningEnabled = merged.operatingMode === 'provisioning'
  if (
    overrides.officialDistribution === undefined &&
    embeddedOfficial &&
    !overrides.officialUpdateSourceUrl
  ) {
    merged.officialDistribution = {
      identity: embeddedOfficial.identity,
      catalogUrl: embeddedOfficial.catalogUrl,
      keyIds: embeddedOfficial.keys.map((key) => key.keyId),
    }
  }
  return validateConfig(merged, options.role ?? 'server')
}
