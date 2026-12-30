import type {
  AgentInstallPlatformDTO,
  AuditEventDTO,
  AuthUser,
  AvailabilityEventDTO,
  ContainerDTO,
  EnrollmentTokenDTO,
  MachineSummary,
  NetworkInterfaceDTO,
  NetworkUsagePoint,
  ProcessHistoryDTO,
  ProcessSnapshotDTO,
  ProvisioningOptionsDTO,
  QuotaGroupDTO,
  ServiceDTO,
  TelemetryHistoryDTO,
} from '@monitoring/protocol'

export interface ApiErrorBody {
  error?: { code?: string; message?: string }
  message?: string
  code?: string
}

export const SESSION_INVALID_EVENT = 'monitoring:session-invalid'
export const REAUTH_REQUIRED_EVENT = 'monitoring:reauth-required'

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
  const url = path.startsWith('/api/') || path.startsWith('http') ? path : `/api/v1${path}`
  const response = await fetch(url, { ...init, headers, credentials: 'same-origin' })
  if (!response.ok) {
    let body: ApiErrorBody = {}
    try {
      body = (await response.json()) as ApiErrorBody
    } catch {
      // Non-JSON error response.
    }
    const apiError = new ApiError(
      body.error?.message ?? body.message ?? `Request failed (${response.status})`,
      response.status,
      body.error?.code ?? body.code,
    )
    if (typeof window !== 'undefined') {
      if (
        response.status === 401 &&
        url.startsWith('/api/v1/') &&
        !url.startsWith('/api/v1/auth/me')
      ) {
        window.dispatchEvent(new Event(SESSION_INVALID_EVENT))
      }
      if (apiError.code === 'reauth_required') {
        window.dispatchEvent(new Event(REAUTH_REQUIRED_EVENT))
      }
    }
    throw apiError
  }
  if (response.status === 204) return undefined as T
  return (await response.json()) as T
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, body?: unknown) =>
    request<T>(path, {
      method: 'POST',
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  patch: <T>(path: string, body: unknown) =>
    request<T>(path, { method: 'PATCH', body: JSON.stringify(body) }),
  put: <T>(path: string, body: unknown) =>
    request<T>(path, { method: 'PUT', body: JSON.stringify(body) }),
  delete: <T = void>(path: string, body?: unknown) =>
    request<T>(path, {
      method: 'DELETE',
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
}

export const queryKeys = {
  session: ['session'] as const,
  authProviders: ['auth-providers'] as const,
  overview: ['overview'] as const,
  machines: ['machines'] as const,
  machine: (id: string) => ['machine', id] as const,
  history: (id: string, range: string) => ['machine', id, 'history', range] as const,
  latest: (id: string) => ['machine', id, 'latest'] as const,
  processes: (id: string) => ['machine', id, 'processes'] as const,
  processHistory: (id: string, pid: number, startedAt: number) =>
    ['machine', id, 'processes', pid, startedAt] as const,
  networkUsage: (id: string, range: string) => ['machine', id, 'network-usage', range] as const,
  speedtests: (id: string) => ['machine', id, 'speedtests'] as const,
  speedtestServers: ['speedtest-servers'] as const,
  speedtestPreview: (machineId: string) => ['speedtest-preview', machineId] as const,
  speedtestProbes: (serverId: string | null) => ['speedtest-probes', serverId] as const,
  speedtestResults: (serverId: string | null) => ['speedtest-server-results', serverId] as const,
  speedtestMachineDefaults: (machineId: string) =>
    ['speedtest-machine-defaults', machineId] as const,
  provisioningJob: (jobId: string | null) => ['provisioning-job', jobId] as const,
  systemMode: ['system', 'mode'] as const,
  interfaces: (id: string) => ['machine', id, 'interfaces'] as const,
  incidents: (status?: string) => ['incidents', status ?? 'all'] as const,
  incident: (id: string) => ['incident', id] as const,
  alertRules: ['alert-rules'] as const,
  services: ['services'] as const,
  containers: ['containers'] as const,
  network: ['network'] as const,
  events: ['events'] as const,
  audit: ['audit'] as const,
  notifications: ['notifications'] as const,
  quotas: ['quotas'] as const,
  monitors: ['monitors'] as const,
  releases: ['agent-releases'] as const,
  softwareUpdates: {
    all: ['software-updates'] as const,
    overview: ['software-updates', 'overview'] as const,
    progress: ['software-updates', 'progress'] as const,
    server: ['software-updates', 'server'] as const,
    releases: ['software-updates', 'releases'] as const,
    settings: ['software-updates', 'settings'] as const,
    preferences: ['software-updates', 'preferences'] as const,
  },
  tokens: ['enrollment-tokens'] as const,
  hostKeys: ['host-keys'] as const,
  provisioningOptions: ['provisioning-options'] as const,
  provisioningJobs: ['provisioning-jobs'] as const,
  settings: ['settings'] as const,
  backups: ['backups'] as const,
  storage: ['storage'] as const,
  installInfo: ['install-info'] as const,
  operations: (machineId?: string) => ['operations', machineId ?? 'all'] as const,
  fleet: ['agent-releases', 'fleet'] as const,
  rollouts: ['rollouts'] as const,
  latency: ['latency'] as const,
  latencyMatrix: (transport: string) => ['latency', 'matrix', transport] as const,
  latencyTargets: ['latency', 'targets'] as const,
  agentConfiguration: {
    all: ['agent-configuration'] as const,
    catalog: ['agent-configuration', 'catalog'] as const,
    overview: ['agent-configuration', 'overview'] as const,
    defaults: ['agent-configuration', 'defaults'] as const,
    profiles: ['agent-configuration', 'profiles'] as const,
    profile: (id: string) => ['agent-configuration', 'profiles', id] as const,
    profileImpact: (id: string) => ['agent-configuration', 'profiles', id, 'impact'] as const,
    machine: (id: string) => ['agent-configuration', 'machines', id] as const,
    revisions: (id: string) => ['agent-configuration', 'machines', id, 'revisions'] as const,
    revision: (id: string, revision: number) =>
      ['agent-configuration', 'machines', id, 'revisions', revision] as const,
  },
}

export interface SessionResponse {
  user: AuthUser
  session: { id: string; createdAt: string; expiresAt: string }
}

export async function fetchSession(): Promise<SessionResponse | null> {
  try {
    return await api.get<SessionResponse>('/api/v1/auth/me')
  } catch (error) {
    if (error instanceof ApiError && (error.status === 401 || error.status === 403)) return null
    throw error
  }
}

export interface AuthProviderInfo {
  id: string
  name: string
}

export interface AuthProvidersResponse {
  providers: AuthProviderInfo[]
}

export async function fetchAuthProviders(): Promise<AuthProvidersResponse> {
  return await api.get<AuthProvidersResponse>('/api/v1/auth/providers')
}

export interface HistoryResponse extends Omit<TelemetryHistoryDTO, 'resolution'> {
  from: number
  to: number
  resolution: string
}

export interface NetworkUsageResponse {
  from: number
  to: number
  points: NetworkUsagePoint[]
}

export interface NetworkPageResponse {
  usage: NetworkUsagePoint[]
  quotas: QuotaGroupDTO[]
  interfaces: NetworkInterfaceDTO[]
}

export interface ServiceWithMachine extends ServiceDTO {
  machineName: string
}

export interface ContainerWithMachine extends ContainerDTO {
  machineName: string
}

export interface EventWithMachine extends AvailabilityEventDTO {
  machineName?: string
}

export interface MachineListResponse {
  machines: MachineSummary[]
}

export interface ScannedHostKey {
  keyType: string
  fingerprint: string
  publicKey?: string
}

export interface HostKey extends ScannedHostKey {
  host: string
  port: number
  status: 'pending' | 'approved'
  approvedAt: number | null
}

export type { ProvisioningOptionsDTO }

export interface InstallInfo {
  appUrl: string
  agentUrl: string
  protocols: number
  arches: string[]
  installCommand: string
  uninstallCommand: string
  platforms?: AgentInstallPlatformDTO[]
  rotateCommand: string
}

export interface EnrollmentTokenCreated extends EnrollmentTokenDTO {
  token: string
  installCommand?: string
}

export interface SettingSectionResponse {
  section: string
  value: Record<string, unknown>
}

export interface StorageStats {
  databaseBytes: number
  walBytes: number
  backupsBytes?: number
  tableRows?: number
}

export interface AuditResponse {
  events: AuditEventDTO[]
}

export interface LatestSnapshot {
  observedAt: number
  receivedAt: number
  cpuPct: number
  cpuUserPct: number
  cpuSystemPct: number
  cpuIowaitPct: number
  cpuStealPct: number
  perCore: Array<number | null>
  load1: number | null
  load5: number | null
  load15: number | null
  memoryTotalBytes: number
  memoryUsedBytes: number
  memoryAvailableBytes: number
  memoryCachedBytes: number | null
  swapTotalBytes: number
  swapUsedBytes: number
  memoryCommitUsedBytes?: number | null
  memoryCommitLimitBytes?: number | null
  memoryCommitPeakBytes?: number | null
  storageUsedBytes: number
  storageTotalBytes: number
  storagePct: number
  temperatureMaxC: number | null
  processCount: number
  uptimeSeconds: number
  netRxBps: number | null
  netTxBps: number | null
  diskReadBps: number | null
  diskWriteBps: number | null
}

export interface LatestTelemetryResponse {
  snapshot: LatestSnapshot | null
  filesystems: Array<{
    mount: string
    fsType: string
    device: string
    label?: string | null
    totalBytes: number
    usedBytes: number
    availableBytes: number
    readOnly: boolean
  }>
  disks: Array<{
    device: string
    readBytes: number
    writeBytes: number
    readOps: number
    writeOps: number
    /** Live read/write throughput in bytes per second; null/absent when unavailable. */
    readBps?: number | null
    writeBps?: number | null
    /** Live read/write operations per second; null/absent when unavailable. */
    readIops?: number | null
    writeIops?: number | null
    utilizationPct: number | null
    /** Aggregate I/O latency retained for legacy samples and compatibility. */
    latencyMs: number | null
    /** Per-direction latency in milliseconds; null/absent when unavailable. */
    readLatencyMs?: number | null
    writeLatencyMs?: number | null
    /** Average disk queue length; null/absent when unavailable. */
    queueLength?: number | null
  }>
  network: Array<{
    interface: string
    displayName?: string | null
    description?: string | null
    mac?: string | null
    mtu?: number | null
    rxBytes: number
    txBytes: number
    rxPackets: number
    txPackets: number
    rxErrors: number
    txErrors: number
    rxDropped: number
    txDropped: number
    rxBps: number | null
    txBps: number | null
    classification: string
  }>
}

export interface ProcessLatestResponse {
  snapshot: ProcessSnapshotDTO | null
}

export interface ProcessHistoryResponse extends ProcessHistoryDTO {}
