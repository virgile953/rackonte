import { COLLECTOR_KEYS, INTERFACE_CLASSIFICATIONS } from '@monitoring/shared'
import { z } from 'zod'

export const NullableFinite = z.number().finite().nullable()

export const CpuSampleSchema = z.object({
  usagePct: z.number().min(0).max(100),
  userPct: z.number().min(0).max(100),
  systemPct: z.number().min(0).max(100),
  idlePct: z.number().min(0).max(100),
  iowaitPct: z.number().min(0).max(100),
  stealPct: z.number().min(0).max(100),
  perCorePct: z.array(z.number().min(0).max(100).nullable()).max(1024),
  load1: NullableFinite,
  load5: NullableFinite,
  load15: NullableFinite,
  frequencyMhz: NullableFinite,
  temperatureMaxC: NullableFinite,
  physicalCores: z.number().int().nonnegative().nullable(),
  logicalCores: z.number().int().nonnegative(),
})

export const MemorySampleSchema = z.object({
  totalBytes: z.number().int().nonnegative(),
  usedBytes: z.number().int().nonnegative(),
  availableBytes: z.number().int().nonnegative(),
  cachedBytes: z.number().int().nonnegative().nullable(),
  buffersBytes: z.number().int().nonnegative().nullable(),
  swapTotalBytes: z.number().int().nonnegative(),
  swapUsedBytes: z.number().int().nonnegative(),
  commitUsedBytes: z.number().int().nonnegative().optional(),
  commitLimitBytes: z.number().int().nonnegative().optional(),
  commitPeakBytes: z.number().int().nonnegative().optional(),
})

export const FilesystemSampleSchema = z.object({
  mount: z.string().min(1).max(512),
  fsType: z.string().max(64),
  device: z.string().max(512),
  label: z.string().max(256).optional(),
  totalBytes: z.number().int().nonnegative(),
  usedBytes: z.number().int().nonnegative(),
  availableBytes: z.number().int().nonnegative(),
  readOnly: z.boolean().optional(),
})

export const DiskSampleSchema = z.object({
  device: z.string().max(128),
  readBytes: z.number().int().nonnegative(),
  writeBytes: z.number().int().nonnegative(),
  readOps: z.number().int().nonnegative(),
  writeOps: z.number().int().nonnegative(),
  readBps: NullableFinite,
  writeBps: NullableFinite,
  utilizationPct: NullableFinite,
  latencyMs: NullableFinite,
  readIops: NullableFinite.optional(),
  writeIops: NullableFinite.optional(),
  readLatencyMs: NullableFinite.optional(),
  writeLatencyMs: NullableFinite.optional(),
  queueLength: NullableFinite.optional(),
  model: z.string().max(256).nullable().optional(),
})

export const NetworkInterfaceSampleSchema = z.object({
  interface: z.string().min(1).max(64),
  name: z.string().max(256).optional(),
  description: z.string().max(512).optional(),
  mac: z.string().max(64).optional(),
  mtu: z.number().int().positive().max(1_048_576).optional(),
  rxBytes: z.number().int().nonnegative(),
  txBytes: z.number().int().nonnegative(),
  rxPackets: z.number().int().nonnegative(),
  txPackets: z.number().int().nonnegative(),
  rxErrors: z.number().int().nonnegative(),
  txErrors: z.number().int().nonnegative(),
  rxDropped: z.number().int().nonnegative(),
  txDropped: z.number().int().nonnegative(),
  rxBps: z.number().nonnegative().nullable(),
  txBps: z.number().nonnegative().nullable(),
  linkUp: z.boolean().nullable(),
  speedMbps: NullableFinite,
  addresses: z.array(z.string().max(128)).max(64),
  classification: z.enum(INTERFACE_CLASSIFICATIONS),
})

export const TemperatureSampleSchema = z.object({
  sensor: z.string().max(128),
  label: z.string().max(128).nullable(),
  celsius: z.number().finite(),
})

export const GpuSampleSchema = z.object({
  index: z.number().int().nonnegative(),
  name: z.string().max(256),
  utilizationPct: NullableFinite,
  memoryUsedBytes: NullableFinite,
  memoryTotalBytes: NullableFinite,
  temperatureC: NullableFinite,
  powerWatts: NullableFinite,
})

export type CpuSample = z.infer<typeof CpuSampleSchema>
export type MemorySample = z.infer<typeof MemorySampleSchema>
export type FilesystemSample = z.infer<typeof FilesystemSampleSchema>
export type DiskSample = z.infer<typeof DiskSampleSchema>
export type NetworkInterfaceSample = z.infer<typeof NetworkInterfaceSampleSchema>
export type TemperatureSample = z.infer<typeof TemperatureSampleSchema>
export type GpuSample = z.infer<typeof GpuSampleSchema>

export const ProcessSampleSchema = z.object({
  pid: z.number().int().positive(),
  startedAt: z.number().int().nonnegative(),
  name: z.string().min(1).max(128),
  command: z.string().min(1).max(256),
  state: z.string().max(16),
  threads: z.number().int().nonnegative(),
  cpuPct: z.number().min(0).nullable(),
  cpuLazyPct: z.number().min(0).nullable(),
  memoryBytes: z.number().int().nonnegative(),
  memoryPct: z.number().min(0).max(100),
})
export type ProcessSample = z.infer<typeof ProcessSampleSchema>

export const ProcessReportSchema = z.object({
  observedAt: z.number().int().nonnegative(),
  totalProcessCount: z.number().int().nonnegative(),
  processes: z.array(ProcessSampleSchema).max(160),
})
export type ProcessReport = z.infer<typeof ProcessReportSchema>

export const TelemetrySnapshotSchema = z.object({
  cpu: CpuSampleSchema,
  memory: MemorySampleSchema,
  uptimeSeconds: z.number().int().nonnegative(),
  processCount: z.number().int().nonnegative().nullable(),
  filesystems: z.array(FilesystemSampleSchema).max(512),
  disks: z.array(DiskSampleSchema).max(256),
  network: z.array(NetworkInterfaceSampleSchema).max(256),
  temperatures: z.array(TemperatureSampleSchema).max(256),
  gpus: z.array(GpuSampleSchema).max(32).optional(),
})
export type TelemetrySnapshot = z.infer<typeof TelemetrySnapshotSchema>

export const HardwareInventorySchema = z.object({
  cpuModel: z.string().max(512).nullable(),
  physicalCores: z.number().int().nonnegative().nullable(),
  logicalCores: z.number().int().nonnegative().nullable(),
  totalMemoryBytes: z.number().int().nonnegative().nullable(),
  memoryModules: z
    .array(
      z.object({
        sizeBytes: z.number().int().nonnegative().nullable(),
        type: z.string().max(64).nullable(),
        speedMhz: z.number().int().nonnegative().nullable(),
        locator: z.string().max(128).nullable(),
      }),
    )
    .max(64)
    .optional(),
  motherboard: z
    .object({
      vendor: z.string().max(256).nullable(),
      name: z.string().max(256).nullable(),
      version: z.string().max(256).nullable(),
    })
    .nullable()
    .optional(),
  bios: z
    .object({
      vendor: z.string().max(256).nullable(),
      version: z.string().max(256).nullable(),
      date: z.string().max(64).nullable(),
    })
    .nullable()
    .optional(),
  gpus: z
    .array(
      z.object({
        name: z.string().max(256),
        vendor: z.string().max(256).nullable(),
        memoryBytes: NullableFinite,
        driver: z.string().max(128).nullable(),
      }),
    )
    .max(16)
    .optional(),
  storageDevices: z
    .array(
      z.object({
        name: z.string().max(128),
        model: z.string().max(256).nullable(),
        sizeBytes: z.number().int().nonnegative().nullable(),
        rotational: z.boolean().nullable(),
        smartHealthy: z.boolean().nullable(),
      }),
    )
    .max(128)
    .optional(),
  thermalSensors: z.array(z.string().max(128)).max(128).optional(),
  virtualization: z.string().max(128).nullable().optional(),
})
export type HardwareInventory = z.infer<typeof HardwareInventorySchema>

export const SystemInventorySchema = z.object({
  hostname: z.string().max(255),
  distribution: z.string().max(128),
  distributionVersion: z.string().max(128),
  kernel: z.string().max(256),
  arch: z.string().max(64),
  bootTime: z.number().int().nonnegative().nullable(),
  timezone: z.string().max(128).nullable(),
  processCount: z.number().int().nonnegative().nullable(),
  platform: z.string().max(32).optional(),
})
export type SystemInventory = z.infer<typeof SystemInventorySchema>

export const InventorySchema = z.object({
  hardware: HardwareInventorySchema,
  system: SystemInventorySchema,
  collectedAt: z.number().int().nonnegative(),
})
export type Inventory = z.infer<typeof InventorySchema>

export const CollectorStateSchema = z.object({
  key: z.enum(COLLECTOR_KEYS),
  available: z.boolean(),
  detail: z.string().max(512).nullable(),
  lastSuccessAt: z.number().int().nonnegative().nullable(),
  lastErrorAt: z.number().int().nonnegative().nullable(),
  lastError: z.string().max(512).nullable(),
  supported: z.boolean().optional(),
  reason: z.string().max(64).nullable().optional(),
})
export type CollectorState = z.infer<typeof CollectorStateSchema>

export const ContainerSchema = z.object({
  id: z.string().max(128),
  name: z.string().max(256),
  image: z.string().max(512),
  state: z.string().max(64),
  status: z.string().max(256).nullable(),
  health: z.string().max(64).nullable(),
  restartCount: z.number().int().nonnegative().nullable(),
  cpuPct: z.number().nonnegative().nullable(),
  memoryBytes: z.number().int().nonnegative().nullable(),
  memoryLimitBytes: z.number().int().nonnegative().nullable(),
  networkRxBytes: z.number().int().nonnegative().nullable(),
  networkTxBytes: z.number().int().nonnegative().nullable(),
  blockReadBytes: z.number().int().nonnegative().nullable(),
  blockWriteBytes: z.number().int().nonnegative().nullable(),
  createdAt: z.number().int().nonnegative().nullable(),
  startedAt: z.number().int().nonnegative().nullable(),
})
export type Container = z.infer<typeof ContainerSchema>

export const ServiceSchema = z.object({
  name: z.string().max(256),
  description: z.string().max(512).nullable(),
  loadState: z.string().max(64),
  activeState: z.string().max(64),
  subState: z.string().max(64),
  unitFileState: z.string().max(64).nullable(),
  failed: z.boolean(),
  lastChangedAt: z.number().int().nonnegative().nullable(),
})
export type Service = z.infer<typeof ServiceSchema>

export const UpdatesSchema = z.object({
  pendingCount: z.number().int().nonnegative().nullable(),
  securityCount: z.number().int().nonnegative().nullable(),
  rebootRequired: z.boolean().nullable(),
  checkedAt: z.number().int().nonnegative(),
  detail: z.string().max(512).nullable(),
})
export type Updates = z.infer<typeof UpdatesSchema>

export const TailscaleInfoSchema = z.object({
  installed: z.boolean(),
  backendState: z.string().max(64).nullable(),
  nodeId: z.string().max(128).nullable(),
  hostname: z.string().max(255).nullable(),
  dnsName: z.string().max(255).nullable(),
  addresses: z.array(z.string().max(128)).max(32),
  online: z.boolean().nullable(),
  relayed: z.boolean().nullable(),
  latencyMs: NullableFinite,
  peersReachable: z.number().int().nonnegative().nullable(),
})
export type TailscaleInfo = z.infer<typeof TailscaleInfoSchema>

export const ActiveMonitoringConfigSchema = z.object({
  schemaVersion: z.number().int().positive(),
  mode: z.literal('managed'),
  revision: z.number().int().positive(),
  generation: z.string().min(1).max(128),
  digest: z.string().min(1).max(256),
})
export type ActiveMonitoringConfig = z.infer<typeof ActiveMonitoringConfigSchema>

export const AnnouncementSchema = z.object({
  type: z.literal('announce'),
  seq: z.number().int().positive(),
  protocolVersion: z.number().int().positive(),
  agentVersion: z.string().max(64),
  machineId: z.string().min(8).max(128),
  bootId: z.string().min(1).max(128),
  sessionId: z.string().min(8).max(128),
  hostname: z.string().max(255),
  startedAt: z.number().int().nonnegative(),
  os: z.object({
    distribution: z.string().max(128),
    distributionVersion: z.string().max(128),
    kernel: z.string().max(256),
    arch: z.string().max(64),
    platform: z.string().max(32).optional(),
  }),
  hardwareSummary: z.object({
    cpuModel: z.string().max(512).nullable(),
    physicalCores: z.number().int().nonnegative().nullable(),
    logicalCores: z.number().int().nonnegative().nullable(),
    totalMemoryBytes: z.number().int().nonnegative().nullable(),
  }),
  collectors: z.array(CollectorStateSchema).max(32),
  interfaces: z
    .array(
      z.object({
        name: z.string().max(64),
        classification: z.enum(INTERFACE_CLASSIFICATIONS),
        addresses: z.array(z.string().max(128)).max(64),
        speedMbps: NullableFinite,
        linkUp: z.boolean().nullable(),
      }),
    )
    .max(256),
  tailscale: TailscaleInfoSchema.nullable().optional(),
  capabilities: z.array(z.string().max(64)).max(64).optional(),
  /** Actively applied managed overlay, if any. Optional for legacy agents. */
  activeMonitoringConfig: ActiveMonitoringConfigSchema.optional(),
  /** Durable privileged helper update state reported for reconciliation. */
  agentUpdate: z
    .object({
      requestId: z.string().min(8).max(128),
      state: z.string().min(1).max(64),
      version: z.string().max(64),
      detail: z.string().max(512).optional(),
    })
    .optional(),
})
export type Announcement = z.infer<typeof AnnouncementSchema>
